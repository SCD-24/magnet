//! The filter guard of the workspace units (pure): the probe that asks a repository's config for
//! its filters and merge drivers, and the strict reading of its answer into the `-c` overrides
//! that go before a checkout, a status or a merge. A filter (`filter.<x>.clean`, `.smudge`,
//! `.process`) and a merge driver (`merge.<x>.driver`) are commands the agent wrote: a filter is
//! overridden, a merge driver is refused.
//!
//! The answer arrives in devflow's output form: git's lines printed again, so one newline
//! follows the last NUL of a `-z` answer, bytes that are not UTF-8 arrive as U+FFFD, and an
//! answer devflow cut ends in its note line instead of a NUL.

use super::target::strings;
use super::{WorkspaceError, Ws};

/// The git arguments of the probe. Its last alternative makes a repository without filters
/// answer with exit 0, so a probe that fails is a refusal and never "no filters".
pub(super) const GUARD_PROBE: [&str; 4] = [
    "config",
    "-z",
    "--get-regexp",
    r"^(filter|merge)\.|^core\.repositoryformatversion$",
];
/// How many filter names one repository may have.
const MAX_FILTERS: usize = 16;
/// The longest filter name, in bytes.
const MAX_NAME_BYTES: usize = 64;
/// What each filter is set to: commands that copy, no long-running process, never required.
const NEUTRAL: [&str; 4] = ["clean=cat", "smudge=cat", "process=", "required=false"];

/// The arguments to put before the git subcommand, for the probe answer `stdout` (`truncated`:
/// it reached the host's stdout cap): `-c merge.renormalize=false` and, per filter name, the
/// settings that make it harmless. A `-c` on the command line wins over the repository's config.
/// Refused: an answer that is cut, is not UTF-8 or holds U+FFFD, a filter name outside 1..=64
/// bytes of `[A-Za-z0-9_-]`, a 17th name, and any merge driver.
pub(super) fn overrides(stdout: &[u8], truncated: bool) -> Ws<Vec<String>> {
    let text = std::str::from_utf8(stdout).map_err(|_| WorkspaceError::Refused)?;
    // Exactly the one newline devflow adds.
    let text = text.strip_suffix('\n').unwrap_or(text);
    let whole = text.is_empty() || text.ends_with('\0');
    if truncated || !whole || text.contains('\u{FFFD}') {
        return Err(WorkspaceError::Refused);
    }
    let mut names: Vec<&str> = Vec::new();
    for entry in text.split_terminator('\0') {
        // An entry is its key, a newline and its value; a key without a value stands alone.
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

/// The filter name the config key `key` holds (`filter.<name>.<setting>`), `None` for a key
/// that is no filter's. Refused: a merge driver, a `filter.` key with no name, and a name that
/// is not in the accepted form.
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
    // The name is all that is before the last dot: a dot in it is found by the form check.
    let name = rest.rsplit_once('.').map(|(name, _)| name);
    let ok = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
    name.filter(|n| (1..=MAX_NAME_BYTES).contains(&n.len()) && n.bytes().all(ok))
        .map(Some)
        .ok_or(WorkspaceError::Refused)
}
