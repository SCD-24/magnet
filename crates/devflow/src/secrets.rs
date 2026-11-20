//! `devflow secrets <range>`: likely secrets in the added lines of a diff.
//!
//! Findings are `path:line rule`; the matched text is never printed or stored.

use std::collections::HashMap;

use regex::Regex;
use serde_json::json;

use crate::changes;
use crate::cli::Ctx;
use crate::out::{Fail, Report};

/// Bits per character at or above which a 32+ character assigned string is flagged.
const ENTROPY_MIN_BITS: f64 = 3.5;

/// Rule name of the high-entropy check.
const ENTROPY_RULE: &str = "high-entropy-assignment";

/// A `@@ -old[,n] +new[,m] @@` hunk header: old count, new start, new count.
const HUNK: &str = r"^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@";

/// A 32+ character token-like literal on the right of an assignment.
const ENTROPY_ASSIGNMENT: &str = r#"[:=]\s*["']?([A-Za-z0-9+/=_-]{32,})["']?"#;

/// Rule name and pattern of every pattern rule.
const RULES: &[(&str, &str)] = &[
    (
        "private-key-block",
        r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----",
    ),
    ("aws-access-key-id", r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    (
        "github-token",
        r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})",
    ),
    ("slack-token", r"\bxox[abposr]-[0-9A-Za-z-]{10,}"),
    ("stripe-key", r"\b[sr]k_live_[0-9A-Za-z]{20,}"),
    ("openai-key", r"\bsk-[A-Za-z0-9_-]{20,}"),
    ("google-api-key", r"\bAIza[0-9A-Za-z_-]{35}"),
    ("gitlab-token", r"\bglpat-[0-9A-Za-z_-]{20,}"),
    ("npm-token", r"\bnpm_[A-Za-z0-9]{36}"),
    (
        "secret-assignment",
        r#"(?i)(?:password|passwd|secret|token|api[_-]?key)\w*["']?\s*[:=]+>?\s*["'][^"'$\s]{16,}["']"#,
    ),
];

/// One added line of the diff.
pub(crate) struct Added {
    /// Path of the file in the new tree.
    pub(crate) path: String,
    /// Line number in the new file.
    pub(crate) line: usize,
    /// The line without its leading `+`.
    pub(crate) text: String,
}

/// Where the diff reader is: the current file, line number and hunk lines still due.
#[derive(Default)]
struct Reader {
    path: Option<String>,
    line: usize,
    old_left: usize,
    new_left: usize,
}

/// `devflow secrets <range>`.
pub fn run(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let [range] = args else {
        return Err(Fail::usage("usage: devflow secrets <range>"));
    };
    if range.starts_with('-') {
        return Err(Fail::usage(format!("not a range: {range}")));
    }
    changes::refuse_unsafe(&ctx.repo.root)?;
    let diff = diff_text(ctx, range)?;
    let rules = compiled_rules();
    let entropy = Regex::new(ENTROPY_ASSIGNMENT).expect("entropy pattern is valid");
    let mut hits = Vec::new();
    for added in added_lines(&diff) {
        for rule in matched_rules(&added.text, &rules, &entropy) {
            hits.push((added.path.clone(), added.line, rule));
        }
    }
    Ok(report(range, &hits))
}

fn report(range: &str, hits: &[(String, usize, &str)]) -> Report {
    let records: Vec<_> = hits
        .iter()
        .map(|(path, line, rule)| json!({ "path": path, "line": line, "rule": rule }))
        .collect();
    Report {
        head: vec![format!("secrets {range}: {} finding(s)", hits.len())],
        items: hits
            .iter()
            .map(|(path, line, rule)| format!("{path}:{line} {rule}"))
            .collect(),
        data: json!({ "findings": records }),
        findings: !hits.is_empty(),
    }
}

fn diff_text(ctx: &Ctx, range: &str) -> Result<String, Fail> {
    let args = [
        "-c",
        "core.quotepath=off",
        "diff",
        "--unified=0",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        range,
        "--",
    ];
    let output = changes::strict_git(&ctx.repo.root, &args)?;
    if output.success() {
        Ok(output.stdout)
    } else {
        Err(Fail::usage(format!("git diff failed: {}", output.stderr)))
    }
}

fn compiled_rules() -> Vec<(&'static str, Regex)> {
    RULES
        .iter()
        .map(|(name, pattern)| (*name, Regex::new(pattern).expect("rule pattern is valid")))
        .collect()
}

/// Names of the rules the line breaks.
fn matched_rules(
    text: &str,
    rules: &[(&'static str, Regex)],
    entropy: &Regex,
) -> Vec<&'static str> {
    let mut names: Vec<&'static str> = rules
        .iter()
        .filter(|(_, pattern)| pattern.is_match(text))
        .map(|(name, _)| *name)
        .collect();
    let random = entropy
        .captures_iter(text)
        .any(|caps| shannon_bits(&caps[1]) >= ENTROPY_MIN_BITS);
    if random {
        names.push(ENTROPY_RULE);
    }
    names
}

/// Shannon entropy of the text, in bits per character.
fn shannon_bits(text: &str) -> f64 {
    let mut counts: HashMap<char, usize> = HashMap::new();
    for ch in text.chars() {
        *counts.entry(ch).or_default() += 1;
    }
    let total = as_f64(text.chars().count());
    counts
        .values()
        .map(|&count| {
            let share = as_f64(count) / total;
            -share * share.log2()
        })
        .sum()
}

fn as_f64(count: usize) -> f64 {
    f64::from(u32::try_from(count).unwrap_or(u32::MAX))
}

/// Every added line of a `--unified=0` diff with its file and new line number.
pub(crate) fn added_lines(diff: &str) -> Vec<Added> {
    let hunk = Regex::new(HUNK).expect("hunk pattern is valid");
    let mut reader = Reader::default();
    let mut added = Vec::new();
    for line in diff.lines() {
        if let Some(item) = reader.feed(line, &hunk) {
            added.push(item);
        }
    }
    added
}

impl Reader {
    /// Takes one diff line; returns it when it is an added line.
    fn feed(&mut self, line: &str, hunk: &Regex) -> Option<Added> {
        if self.old_left == 0 && self.new_left == 0 {
            self.header(line, hunk);
            return None;
        }
        if let Some(text) = line.strip_prefix('+') {
            self.new_left -= 1;
            self.line += 1;
            let path = self.path.clone()?;
            return Some(Added {
                path,
                line: self.line - 1,
                text: text.to_owned(),
            });
        }
        if line.starts_with('-') {
            self.old_left = self.old_left.saturating_sub(1);
        }
        None
    }

    /// Outside a hunk: reads the new file path or the next hunk header.
    fn header(&mut self, line: &str, hunk: &Regex) {
        if let Some(name) = line.strip_prefix("+++ ") {
            let name = unquote(name.trim_end_matches('\t'));
            self.path = name.strip_prefix("b/").map(str::to_owned);
        } else if let Some(caps) = hunk.captures(line) {
            let count = |index: usize| {
                caps.get(index)
                    .map_or(1, |m| m.as_str().parse().unwrap_or(1))
            };
            self.old_left = count(1);
            self.line = caps[2].parse().unwrap_or(1);
            self.new_left = count(3);
        }
    }
}

/// A path as git prints it: C-quoted (`"b/a\"b"`) when it holds a quote, a
/// backslash or a control character, else as is.
fn unquote(name: &str) -> String {
    let Some(inner) = name.strip_prefix('"').and_then(|n| n.strip_suffix('"')) else {
        return name.to_owned();
    };
    let mut bytes = Vec::new();
    let mut rest = inner.bytes();
    while let Some(byte) = rest.next() {
        if byte != b'\\' {
            bytes.push(byte);
            continue;
        }
        let Some(escaped) = rest.next() else { break };
        bytes.push(match escaped {
            b'a' => 7,
            b'b' => 8,
            b't' => b'\t',
            b'n' => b'\n',
            b'v' => 11,
            b'f' => 12,
            b'r' => b'\r',
            b'0'..=b'7' => octal(escaped, &mut rest),
            other => other,
        });
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// The byte of a three-digit octal escape whose first digit is `first`.
fn octal(first: u8, rest: &mut impl Iterator<Item = u8>) -> u8 {
    let digits = [
        first,
        rest.next().unwrap_or(b'0'),
        rest.next().unwrap_or(b'0'),
    ];
    digits.iter().fold(0u8, |acc, digit| {
        acc.wrapping_mul(8).wrapping_add(digit.wrapping_sub(b'0'))
    })
}
