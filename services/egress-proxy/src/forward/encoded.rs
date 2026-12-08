//! Encoded spellings of a secret: JSON string escapes (`\/`, `\u002b`) and percent-encoding
//! (`%2B`, `+` for a space), with upper- and lower-case hex.
//!
//! A server that echoes a credential back may have run it through a JSON or URL encoder first.
//! Encoders differ only in which characters they escape (PHP escapes `/`, .NET escapes `+`, Go
//! escapes `<>&`, `encodeURIComponent` keeps `!*'()`), and each one treats a given character the
//! same way every time. So the distinct characters of the secret are tried raw and escaped. A
//! secret made only of letters and digits has no other spelling, so a typical token costs nothing
//! extra.
//!
//! The spellings are generated in three tiers, each over every form before the next starts, so a
//! full budget (see [`Patterns`]) drops the least likely spellings first:
//!
//! 1. the uniform spellings: every character the same way (all raw, all escaped, ...);
//! 2. every combination of raw and escaped characters, when there are at most
//!    [`MAX_COMBINATIONS`] of them for the form, kind and hex case;
//! 3. every single-character change from the usual spelling.
//!
//! A candidate's length is worked out before it is built, and one that no longer fits the budget is
//! never built, so a long secret with many distinct characters costs time and memory only up to the
//! budget.

use std::collections::{BTreeMap, HashSet};
use std::fmt::Write;

/// Most combinations tried per secret, form and hex case. Past it only the uniform spellings and
/// every single-character change are kept, so the pattern count stays linear in the secret's
/// distinct special characters (and is cut off by the budget anyway).
const MAX_COMBINATIONS: usize = 64;

/// How many times the byte budget may be built in all, repeated spellings included.
const WORK_FACTOR: usize = 4;

/// The patterns to scrub for, within a budget on how many and how many bytes in all.
///
/// A [`Self::require`]d pattern (the secret and its derived plain forms) is always kept, whatever
/// the budget says: dropping it would leave the secret itself unscrubbed. Every other pattern
/// is kept only while it fits what is left of the budget.
pub(super) struct Patterns {
    seen: HashSet<Vec<u8>>,
    list: Vec<Vec<u8>>,
    slots_left: usize,
    bytes_left: usize,
    /// Bytes still allowed to be built, kept or not: a repeated spelling costs work, not budget.
    work_left: usize,
}

impl Patterns {
    /// An empty set that may grow to `max_patterns` patterns and `max_bytes` bytes in all.
    pub(super) fn new(max_patterns: usize, max_bytes: usize) -> Self {
        Self {
            seen: HashSet::new(),
            list: Vec::new(),
            slots_left: max_patterns,
            bytes_left: max_bytes,
            work_left: max_bytes.saturating_mul(WORK_FACTOR),
        }
    }

    /// Keeps `pattern` whatever the budget; an empty or repeated one is ignored.
    pub(super) fn require(&mut self, pattern: Vec<u8>) {
        if pattern.is_empty() || !self.seen.insert(pattern.clone()) {
            return;
        }
        self.charge(pattern.len());
        self.list.push(pattern);
    }

    /// The patterns, in no particular order.
    pub(super) fn into_vec(self) -> Vec<Vec<u8>> {
        self.list
    }

    fn charge(&mut self, len: usize) {
        self.slots_left = self.slots_left.saturating_sub(1);
        self.bytes_left = self.bytes_left.saturating_sub(len);
    }

    /// True when no further pattern can fit.
    fn full(&self) -> bool {
        self.slots_left == 0 || self.bytes_left == 0 || self.work_left == 0
    }

    /// True when a pattern of `len` bytes fits what is left.
    fn fits(&self, len: usize) -> bool {
        len > 0 && self.slots_left > 0 && len <= self.bytes_left.min(self.work_left)
    }

    /// Keeps `pattern` if it is new (the caller has checked [`Self::fits`]).
    fn offer(&mut self, pattern: String) {
        let pattern = pattern.into_bytes();
        self.work_left = self.work_left.saturating_sub(pattern.len());
        if self.seen.contains(&pattern) {
            return;
        }
        self.seen.insert(pattern.clone());
        self.charge(pattern.len());
        self.list.push(pattern);
    }
}

/// Adds the JSON-escaped and percent-encoded spellings of every UTF-8 form in `forms` to `out`,
/// until the budget of `out` is spent. A form that is not UTF-8 (a decoded Basic value can be
/// binary) has none: an encoder works on text.
pub(super) fn add_encoded(forms: &[Vec<u8>], out: &mut Patterns) {
    if out.full() {
        return;
    }
    let plans: Vec<Plan<'_>> = forms
        .iter()
        .filter_map(|f| std::str::from_utf8(f).ok())
        .flat_map(plans)
        .collect();
    for tier in [Tier::Uniform, Tier::Combinations, Tier::Single] {
        for plan in &plans {
            if out.full() {
                return;
            }
            plan.emit(tier, out);
        }
    }
}

/// Hex digit case of an escape.
#[derive(Clone, Copy)]
enum Hex {
    Lower,
    Upper,
}

impl Hex {
    fn digits(self, value: u16, width: usize) -> String {
        match self {
            Self::Lower => format!("{value:0width$x}"),
            Self::Upper => format!("{value:0width$X}"),
        }
    }
}

/// The ways one character may be written, the usual one first.
type Spellings = fn(char, Hex) -> Vec<String>;

/// Which spellings [`Plan::emit`] generates.
#[derive(Clone, Copy)]
enum Tier {
    Uniform,
    Combinations,
    Single,
}

/// One distinct character of a form, how often it occurs and its spellings.
struct Entry {
    ch: char,
    count: usize,
    spellings: Vec<String>,
}

impl Entry {
    /// Bytes this character takes in the form when written as spelling `pick`.
    fn len_as(&self, pick: usize) -> usize {
        self.count * self.spellings[pick].len()
    }
}

/// A form with the spellings of its distinct characters under one kind of encoding and hex case.
struct Plan<'a> {
    text: &'a str,
    /// Sorted by character.
    entries: Vec<Entry>,
}

/// A plan for each kind of encoding and hex case of `text`.
fn plans(text: &str) -> Vec<Plan<'_>> {
    let mut counts = BTreeMap::new();
    for c in text.chars() {
        *counts.entry(c).or_insert(0usize) += 1;
    }
    let mut out = Vec::new();
    for spellings in [json as Spellings, percent as Spellings] {
        for hex in [Hex::Lower, Hex::Upper] {
            let entries = counts
                .iter()
                .map(|(&ch, &count)| Entry {
                    ch,
                    count,
                    spellings: spellings(ch, hex),
                })
                .collect();
            out.push(Plan { text, entries });
        }
    }
    out
}

impl Plan<'_> {
    /// Offers the spellings of `tier` to `out`, stopping when it is full.
    fn emit(&self, tier: Tier, out: &mut Patterns) {
        match tier {
            Tier::Uniform => self.uniform(out),
            Tier::Combinations => self.combinations(out),
            Tier::Single => self.single(out),
        }
    }

    /// Builds the form with spelling `pick(i)` for the `i`th entry, if its `len` fits `out`.
    fn offer(&self, len: usize, pick: impl Fn(usize) -> usize, out: &mut Patterns) {
        if !out.fits(len) {
            return;
        }
        let mut text = String::with_capacity(len);
        for c in self.text.chars() {
            if let Ok(at) = self.entries.binary_search_by(|e| e.ch.cmp(&c)) {
                text.push_str(&self.entries[at].spellings[pick(at)]);
            }
        }
        out.offer(text);
    }

    fn uniform(&self, out: &mut Patterns) {
        let widest = self.entries.iter().map(|e| e.spellings.len()).max();
        for a in 0..widest.unwrap_or(0) {
            let pick = |i: usize| a.min(self.entries[i].spellings.len() - 1);
            let len = (0..self.entries.len())
                .map(|i| self.entries[i].len_as(pick(i)))
                .sum();
            self.offer(len, pick, out);
        }
    }

    fn combinations(&self, out: &mut Patterns) {
        let total = self
            .entries
            .iter()
            .try_fold(1usize, |acc, e| acc.checked_mul(e.spellings.len()));
        let Some(total) = total.filter(|t| *t <= MAX_COMBINATIONS) else {
            return;
        };
        for mut n in 0..total {
            let picks: Vec<usize> = self
                .entries
                .iter()
                .map(|e| {
                    let radix = e.spellings.len();
                    let digit = n % radix;
                    n /= radix;
                    digit
                })
                .collect();
            let len = (0..picks.len())
                .map(|i| self.entries[i].len_as(picks[i]))
                .sum();
            self.offer(len, |i| picks[i], out);
        }
    }

    fn single(&self, out: &mut Patterns) {
        let usual: usize = self.entries.iter().map(|e| e.len_as(0)).sum();
        for (at, entry) in self.entries.iter().enumerate() {
            for i in 1..entry.spellings.len() {
                if out.full() {
                    return;
                }
                let len = usual - entry.len_as(0) + entry.len_as(i);
                self.offer(len, |j| if j == at { i } else { 0 }, out);
            }
        }
    }
}

/// `\uXXXX` for `c` (a surrogate pair above U+FFFF).
fn unicode_escape(c: char, hex: Hex) -> String {
    let mut units = [0u16; 2];
    let units = c.encode_utf16(&mut units);
    let mut out = String::new();
    for u in units.iter() {
        let _ = write!(out, "\\u{}", hex.digits(*u, 4));
    }
    out
}

/// A character inside a JSON string. Letters and digits are never escaped; `"` and `\` always
/// are; a control character has no raw form; `/` may also be `\/`; any other character may be
/// raw or `\uXXXX` (an encoder escapes some of them: non-ASCII, `<>&`, `+`, `'`, ...).
fn json(c: char, hex: Hex) -> Vec<String> {
    let raw = c.to_string();
    let escaped = unicode_escape(c, hex);
    match c {
        '"' => vec!["\\\"".into(), escaped],
        '\\' => vec!["\\\\".into(), escaped],
        '/' => vec![raw, "\\/".into(), escaped],
        '\n' => vec!["\\n".into(), escaped],
        '\r' => vec!["\\r".into(), escaped],
        '\t' => vec!["\\t".into(), escaped],
        '\u{8}' => vec!["\\b".into(), escaped],
        '\u{c}' => vec!["\\f".into(), escaped],
        c if c.is_control() => vec![escaped],
        c if c.is_ascii_alphanumeric() => vec![raw],
        _ => vec![raw, escaped],
    }
}

/// A character in a URL or form body. Unreserved characters (`A-Za-z0-9-._~`) are never encoded;
/// a space may also be `+`; any other character may be raw or `%XX` per UTF-8 byte (an encoder
/// keeps some of `!*'()/:@` and the like).
fn percent(c: char, hex: Hex) -> Vec<String> {
    let raw = c.to_string();
    if c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_' | '~') {
        return vec![raw];
    }
    let mut bytes = [0u8; 4];
    let mut encoded = String::new();
    for b in c.encode_utf8(&mut bytes).bytes() {
        let _ = write!(encoded, "%{}", hex.digits(u16::from(b), 2));
    }
    if c == ' ' {
        vec![raw, encoded, "+".into()]
    } else {
        vec![raw, encoded]
    }
}
