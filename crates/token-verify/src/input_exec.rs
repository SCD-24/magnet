use serde_json::{Map, Value};

use crate::input::{Invalid, EXEC_TIMEOUT_MAX_S, EXEC_TIMEOUT_MIN_S};
use crate::input_home::home_path;

pub const EXEC_NET_REGISTRIES: &str = "registries";

const EXEC_KEYS: [&str; 6] = ["command", "timeout_s", "cwd", "safe", "net", "with_secret"];

const SECRET_NAME_MAX: usize = 40;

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

fn is_secret_name(v: &Value) -> bool {
    v.as_str().is_some_and(|n| {
        (1..=SECRET_NAME_MAX).contains(&n.len())
            && n.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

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

pub(crate) fn optional_cwd(obj: &Map<String, Value>) -> Result<Option<&str>, Invalid> {
    match obj.get("cwd") {
        None => Ok(None),
        Some(v) => v.as_str().and_then(home_path).map(Some).ok_or(Invalid),
    }
}

pub(crate) fn optional_net(obj: &Map<String, Value>) -> Option<&'static str> {
    match obj.get("net") {
        None => Some(""),
        Some(v) => (v.as_str()? == EXEC_NET_REGISTRIES).then_some(EXEC_NET_REGISTRIES),
    }
}

#[cfg(test)]
#[path = "input_exec_tests.rs"]
mod tests;
