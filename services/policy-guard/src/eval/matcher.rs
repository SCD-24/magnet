use serde_json::Value;

#[derive(Debug, Clone, Copy)]
pub struct Target<'a> {
    pub tool_ref: &'a str,
    pub host: Option<&'a str>,
    pub arguments: &'a Value,
}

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
