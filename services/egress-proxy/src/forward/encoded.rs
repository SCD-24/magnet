//! Encoded spellings of a secret: JSON string escapes (`\/`, `\u002b`) and percent-encoding
//! (`%2B`, `+` for a space), with upper- and lower-case hex.
//!
//! A server that echoes a credential back may have run it through a JSON or URL encoder first.
//! Encoders differ only in which characters they escape (PHP escapes `/`, .NET escapes `+`, Go
//! escapes `<>&`, `encodeURIComponent` keeps `!*'()`), and each one treats a given character the
//! same way every time. So every distinct character of the secret is tried both raw and escaped,
//! for each hex case, and every combination is a needle. A secret made only of letters and digits
//! has no other spelling, so a typical token costs nothing extra.

use std::collections::BTreeSet;
use std::fmt::Write;

/// Most combinations tried per secret, form and hex case. Past it only the uniform spellings
/// (every character raw, every character escaped the same way) and every single-character change
/// are kept, so the needle count stays linear in the secret's distinct special characters.
const MAX_COMBINATIONS: usize = 64;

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

/// Every JSON-escaped and percent-encoded spelling of `form` other than `form` itself. Empty when
/// `form` is not UTF-8 (a decoded Basic value can be binary): an encoder works on text.
pub(super) fn encoded(form: &[u8]) -> Vec<Vec<u8>> {
    let Ok(text) = std::str::from_utf8(form) else {
        return Vec::new();
    };
    let mut out = BTreeSet::new();
    for spellings in [json as Spellings, percent as Spellings] {
        for hex in [Hex::Lower, Hex::Upper] {
            out.extend(spell(text, spellings, hex));
        }
    }
    out.into_iter()
        .map(String::into_bytes)
        .filter(|v| v.as_slice() != form)
        .collect()
}

/// Every combination of spellings of the distinct characters of `text`.
fn spell(text: &str, spellings: Spellings, hex: Hex) -> Vec<String> {
    let distinct: BTreeSet<char> = text.chars().collect();
    let table: Vec<(char, Vec<String>)> = distinct
        .into_iter()
        .map(|c| (c, spellings(c, hex)))
        .collect();
    let lens: Vec<usize> = table.iter().map(|(_, s)| s.len()).collect();
    assignments(&lens)
        .into_iter()
        .map(|pick| {
            text.chars()
                .map(|c| {
                    let at = table.iter().position(|(t, _)| *t == c).unwrap_or(0);
                    table[at].1[pick[at]].as_str()
                })
                .collect()
        })
        .collect()
}

/// Which spelling each character takes: every combination of `lens` choices, or when there are
/// more than [`MAX_COMBINATIONS`] the uniform ones plus each single change from the first.
fn assignments(lens: &[usize]) -> Vec<Vec<usize>> {
    let total = lens
        .iter()
        .try_fold(1usize, |acc, l| acc.checked_mul(*l))
        .unwrap_or(usize::MAX);
    if total <= MAX_COMBINATIONS {
        let mut all = vec![Vec::new()];
        for &len in lens {
            all = all
                .into_iter()
                .flat_map(|prefix| {
                    (0..len).map(move |i| {
                        let mut next = prefix.clone();
                        next.push(i);
                        next
                    })
                })
                .collect();
        }
        return all;
    }
    let widest = lens.iter().copied().max().unwrap_or(1);
    let mut all: Vec<Vec<usize>> = (0..widest)
        .map(|a| lens.iter().map(|l| a.min(l - 1)).collect())
        .collect();
    for (at, &len) in lens.iter().enumerate() {
        for i in 1..len {
            let mut pick = vec![0; lens.len()];
            pick[at] = i;
            all.push(pick);
        }
    }
    all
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
