use std::collections::{BTreeMap, HashSet};
use std::fmt::Write;

const MAX_COMBINATIONS: usize = 64;

const WORK_FACTOR: usize = 4;

pub(super) struct Patterns {
    seen: HashSet<Vec<u8>>,
    list: Vec<Vec<u8>>,
    slots_left: usize,
    bytes_left: usize,
    work_left: usize,
}

impl Patterns {
    pub(super) fn new(max_patterns: usize, max_bytes: usize) -> Self {
        Self {
            seen: HashSet::new(),
            list: Vec::new(),
            slots_left: max_patterns,
            bytes_left: max_bytes,
            work_left: max_bytes.saturating_mul(WORK_FACTOR),
        }
    }

    pub(super) fn require(&mut self, pattern: Vec<u8>) {
        if pattern.is_empty() || !self.seen.insert(pattern.clone()) {
            return;
        }
        self.charge(pattern.len());
        self.list.push(pattern);
    }

    pub(super) fn into_vec(self) -> Vec<Vec<u8>> {
        self.list
    }

    fn charge(&mut self, len: usize) {
        self.slots_left = self.slots_left.saturating_sub(1);
        self.bytes_left = self.bytes_left.saturating_sub(len);
    }

    fn full(&self) -> bool {
        self.slots_left == 0 || self.bytes_left == 0 || self.work_left == 0
    }

    fn fits(&self, len: usize) -> bool {
        len > 0 && self.slots_left > 0 && len <= self.bytes_left.min(self.work_left)
    }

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

type Spellings = fn(char, Hex) -> Vec<String>;

#[derive(Clone, Copy)]
enum Tier {
    Uniform,
    Combinations,
    Single,
}

struct Entry {
    ch: char,
    count: usize,
    spellings: Vec<String>,
}

impl Entry {
    fn len_as(&self, pick: usize) -> usize {
        self.count * self.spellings[pick].len()
    }
}

struct Plan<'a> {
    text: &'a str,
    entries: Vec<Entry>,
}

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
    fn emit(&self, tier: Tier, out: &mut Patterns) {
        match tier {
            Tier::Uniform => self.uniform(out),
            Tier::Combinations => self.combinations(out),
            Tier::Single => self.single(out),
        }
    }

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

fn unicode_escape(c: char, hex: Hex) -> String {
    let mut units = [0u16; 2];
    let units = c.encode_utf16(&mut units);
    let mut out = String::new();
    for u in units.iter() {
        let _ = write!(out, "\\u{}", hex.digits(*u, 4));
    }
    out
}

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
