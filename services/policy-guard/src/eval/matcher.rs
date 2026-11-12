//! Rule condition matching: `tool_ref` glob, destination host, argument path equals/in.

use serde_json::Value;

/// What a rule's conditions are matched against.
#[derive(Debug, Clone, Copy)]
pub struct Target<'a> {
    /// Tool reference.
    pub tool_ref: &'a str,
    /// Destination host (lowercase), if parseable.
    pub host: Option<&'a str>,
    /// Parsed arguments.
    pub arguments: &'a Value,
}

/// Glob match where `*` matches any run of characters.
#[must_use]
pub fn glob_match(pattern: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pattern.chars().collect(), text.chars().collect());
    let (mut pi, mut ti) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while ti < t.len() {
        if pi < p.len() && p[pi] == '*' {
            star = Some((pi, ti));
            pi += 1;
        } else if pi < p.len() && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if let Some((sp, st)) = star {
            pi = sp + 1;
            ti = st + 1;
            star = Some((sp, st + 1));
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|c| *c == '*')
}

/// A stored host pattern or domain without its one trailing (root) dot, to compare with a host
/// from `parse_destination`, which never has one. Case is left as stored, and a dot right after
/// `*` stays, so `*.` never turns into the any-host wildcard.
#[must_use]
pub fn strip_root_dot(pattern: &str) -> &str {
    match pattern.strip_suffix('.') {
        Some(p) if !p.ends_with('*') => p,
        _ => pattern,
    }
}

fn arg_matches(cond: &Value, args: &Value) -> Option<bool> {
    let actual = args.pointer(cond.get("path")?.as_str()?);
    if let Some(expected) = cond.get("equals") {
        return Some(actual == Some(expected));
    }
    let options = cond.get("in")?.as_array()?;
    Some(actual.is_some_and(|a| options.contains(a)))
}

/// Evaluates `conditions` (all present keys must hold). `None` means malformed.
#[must_use]
pub fn conditions_match(conditions: &Value, target: &Target<'_>) -> Option<bool> {
    let map = conditions.as_object()?;
    for (key, value) in map {
        let ok = match key.as_str() {
            "tool_ref" => glob_match(value.as_str()?, target.tool_ref),
            "destination_host" => target
                .host
                .is_some_and(|h| glob_match(strip_root_dot(value.as_str().unwrap_or_default()), h)),
            "args" => {
                let mut all = true;
                for c in value.as_array()? {
                    all &= arg_matches(c, target.arguments)?;
                }
                all
            }
            _ => return None,
        };
        if !ok {
            return Some(false);
        }
    }
    Some(true)
}
