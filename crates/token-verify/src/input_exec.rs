//! Mapping of `exec` and its options: a working directory under `~/` (`cwd`), a sandboxed run
//! (`safe`) and network access to the package registries (`net`).

use serde_json::{Map, Value};

use crate::input::{Invalid, EXEC_TIMEOUT_MAX_S, EXEC_TIMEOUT_MIN_S};
use crate::input_home::home_path;

/// The only value of `exec`'s `net` option: network access to the package registries.
pub const EXEC_NET_REGISTRIES: &str = "registries";

/// Every key an `exec` call may carry.
const EXEC_KEYS: [&str; 5] = ["command", "timeout_s", "cwd", "safe", "net"];

/// `exec` is `[command, timeout_s]` when no option is set, so a plain call stays as before;
/// otherwise `[command, timeout_s, cwd, safe, net]`, with `cwd` the part after `~/`, `safe`
/// `"true"` or empty and `net` [`EXEC_NET_REGISTRIES`] or empty. `command` is a non-empty string
/// and `timeout_s` an integer in [`EXEC_TIMEOUT_MIN_S`] to [`EXEC_TIMEOUT_MAX_S`]. `safe: true`
/// and `net` each need `cwd`, and never go together; `safe: false` is the same as no `safe`.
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
    let mut args = vec![command.to_owned(), timeout.to_string()];
    let (cwd, safe, net) = exec_options(obj)?;
    if let Some(cwd) = cwd {
        let safe = if safe { "true" } else { "" };
        args.extend([cwd.to_owned(), safe.to_owned(), net.to_owned()]);
    }
    Some(args)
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
