use super::target::strings;
use super::{WorkspaceError, Ws};

pub(super) const GUARD_PROBE: [&str; 4] = [
    "config",
    "-z",
    "--get-regexp",
    r"^(filter|merge)\.|^core\.repositoryformatversion$",
];
const MAX_FILTERS: usize = 16;
const MAX_NAME_BYTES: usize = 64;
const NEUTRAL: [&str; 4] = ["clean=cat", "smudge=cat", "process=", "required=false"];

pub(super) fn overrides(stdout: &[u8], truncated: bool) -> Ws<Vec<String>> {
    let text = std::str::from_utf8(stdout).map_err(|_| WorkspaceError::Refused)?;
    let text = text.strip_suffix('\n').unwrap_or(text);
    let whole = text.is_empty() || text.ends_with('\0');
    if truncated || !whole || text.contains('\u{FFFD}') {
        return Err(WorkspaceError::Refused);
    }
    let mut names: Vec<&str> = Vec::new();
    for entry in text.split_terminator('\0') {
        let key = entry.split('\n').next().unwrap_or(entry);
        match filter_name(key)? {
            Some(name) if !names.contains(&name) => names.push(name),
            _ => {}
        }
    }
    if names.len() > MAX_FILTERS {
        return Err(WorkspaceError::Refused);
    }
    let mut args = strings(&["-c", "merge.renormalize=false"]);
    let settings = names.iter().flat_map(|name| NEUTRAL.map(|s| (name, s)));
    for (name, setting) in settings {
        args.extend(["-c".to_string(), format!("filter.{name}.{setting}")]);
    }
    Ok(args)
}

fn filter_name(key: &str) -> Ws<Option<&str>> {
    let driver = key
        .strip_prefix("merge.")
        .and_then(|rest| rest.strip_suffix(".driver"));
    if driver.is_some_and(|name| !name.is_empty()) {
        return Err(WorkspaceError::Refused);
    }
    let Some(rest) = key.strip_prefix("filter.") else {
        return Ok(None);
    };
    let name = rest.rsplit_once('.').map(|(name, _)| name);
    let ok = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
    name.filter(|n| (1..=MAX_NAME_BYTES).contains(&n.len()) && n.bytes().all(ok))
        .map(Some)
        .ok_or(WorkspaceError::Refused)
}
