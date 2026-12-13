//! Mapping of `exec` and its options: a working directory under `~/` (`cwd`), a sandboxed run
//! (`safe`), network access to the package registries (`net`) and a secret window (`with_secret`).

use serde_json::{Map, Value};

use crate::input::{Invalid, EXEC_TIMEOUT_MAX_S, EXEC_TIMEOUT_MIN_S};
use crate::input_home::home_path;

/// The only value of `exec`'s `net` option: network access to the package registries.
pub const EXEC_NET_REGISTRIES: &str = "registries";

/// Every key an `exec` call may carry.
const EXEC_KEYS: [&str; 6] = ["command", "timeout_s", "cwd", "safe", "net", "with_secret"];

/// Longest `with_secret` name, the length of a secret name.
const SECRET_NAME_MAX: usize = 40;

/// `exec` is `[command, timeout_s]` when no option is set, so a plain call stays as before;
/// otherwise `[command, timeout_s, cwd, safe, net]`, with `cwd` the part after `~/`, `safe`
/// `"true"` or empty and `net` [`EXEC_NET_REGISTRIES`] or empty. `command` is a non-empty string
/// and `timeout_s` an integer in [`EXEC_TIMEOUT_MIN_S`] to [`EXEC_TIMEOUT_MAX_S`]. `safe: true`
/// and `net` each need `cwd`, and never go together; `safe: false` is the same as no `safe`.
/// `with_secret` names one of the caller's secrets (`^[a-z0-9-]{1,40}$`). It is checked here but
/// never reaches the daemon's `args`: the window lives at the Guard and the egress proxy, and the
/// daemon runs the same command, so the args of a call with it equal those of the call without.
pub(crate) fn exec_args(arguments: &Value) -> Option<Vec<String>> {
    let obj = arguments.as_object()?;
    if !obj.keys().all(|k| EXEC_KEYS.contains(&k.as_str())) {
        return None;
    }
    let command = obj.get("command")?.as_str().filter(|c| !c.is_empty())?;
    let timeout = obj
        .get("timeout_s")?
        .as_i64()
        .filter(|t| (EXEC_TIMEOUT_MIN_S..=EXEC_TIMEOUT_MAX_S).contains(t))?;
    if !obj.get("with_secret").is_none_or(is_secret_name) {
        return None;
    }
    let mut args = vec![command.to_owned(), timeout.to_string()];
    let (cwd, safe, net) = exec_options(obj)?;
    if let Some(cwd) = cwd {
        let safe = if safe { "true" } else { "" };
        args.extend([cwd.to_owned(), safe.to_owned(), net.to_owned()]);
    }
    Some(args)
}

/// Whether `v` is a secret name: a string of 1 to [`SECRET_NAME_MAX`] of `a-z`, `0-9` and `-`.
fn is_secret_name(v: &Value) -> bool {
    v.as_str().is_some_and(|n| {
        (1..=SECRET_NAME_MAX).contains(&n.len())
            && n.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

/// The `cwd` (after `~/`), `safe` and `net` (empty when absent) options of `exec`; `None` when
/// one is invalid, `safe: true` or `net` comes without `cwd`, or both come together.
fn exec_options(obj: &Map<String, Value>) -> Option<(Option<&str>, bool, &'static str)> {
    let cwd = optional_cwd(obj).ok()?;
    let safe = match obj.get("safe") {
        None => false,
        Some(v) => v.as_bool()?,
    };
    let net = optional_net(obj)?;
    let ok = (cwd.is_some() || (!safe && net.is_empty())) && (!safe || net.is_empty());
    ok.then_some((cwd, safe, net))
}

/// The optional `cwd` of `obj`, as the part after `~/`: `Ok(None)` when absent, `Err` when it is
/// not a valid `~/` path.
pub(crate) fn optional_cwd(obj: &Map<String, Value>) -> Result<Option<&str>, Invalid> {
    match obj.get("cwd") {
        None => Ok(None),
        Some(v) => v.as_str().and_then(home_path).map(Some).ok_or(Invalid),
    }
}

/// The optional `net` of `obj`: empty when absent, `None` unless it is [`EXEC_NET_REGISTRIES`].
pub(crate) fn optional_net(obj: &Map<String, Value>) -> Option<&'static str> {
    match obj.get("net") {
        None => Some(""),
        Some(v) => (v.as_str()? == EXEC_NET_REGISTRIES).then_some(EXEC_NET_REGISTRIES),
    }
}

#[cfg(test)]
#[path = "input_exec_tests.rs"]
mod tests;
