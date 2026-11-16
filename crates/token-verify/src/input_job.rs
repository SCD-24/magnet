//! Mapping of `run_job`: a named command that runs to completion in the background, with an
//! optional time limit, working directory under `~/` and network access to the package
//! registries.

use serde_json::Value;

use crate::input::{
    optional_int, program_name_ok, PROGRAM_COMMAND_MAX_CHARS, PROGRAM_COMMAND_MIN_CHARS,
};
use crate::input_exec::{optional_cwd, optional_net};

/// Fewest minutes a `run_job` may run.
pub const RUN_JOB_MINUTES_MIN: i64 = 1;
/// Minutes a `run_job` may run when the call names none.
pub const RUN_JOB_MINUTES_DEFAULT: i64 = 30;
/// Most minutes of a `run_job` the codec accepts. This is only the shape check; the Computer
/// Runtime may enforce tighter limits.
pub const RUN_JOB_MINUTES_CODEC_MAX: i64 = 120;

/// Every key a `run_job` call may carry.
const RUN_JOB_KEYS: [&str; 5] = ["name", "command", "minutes", "cwd", "net"];

/// `run_job` is always `[name, command, minutes, cwd, net]`: a valid program name, a command of
/// [`PROGRAM_COMMAND_MIN_CHARS`] to [`PROGRAM_COMMAND_MAX_CHARS`] characters without NUL, the
/// minutes in [`RUN_JOB_MINUTES_MIN`] to [`RUN_JOB_MINUTES_CODEC_MAX`] (default
/// [`RUN_JOB_MINUTES_DEFAULT`]), `cwd` as the part after `~/` or empty, and `net` as
/// `"registries"` or empty. `net` needs `cwd`.
pub(crate) fn run_job_args(arguments: &Value) -> Option<Vec<String>> {
    let obj = arguments.as_object()?;
    if !obj.keys().all(|k| RUN_JOB_KEYS.contains(&k.as_str())) {
        return None;
    }
    let name = obj.get("name")?.as_str().filter(|n| program_name_ok(n))?;
    let command = obj.get("command")?.as_str().filter(|c| {
        (PROGRAM_COMMAND_MIN_CHARS..=PROGRAM_COMMAND_MAX_CHARS).contains(&c.chars().count())
            && !c.contains('\0')
    })?;
    let minutes = optional_int(
        arguments,
        "minutes",
        RUN_JOB_MINUTES_MIN..=RUN_JOB_MINUTES_CODEC_MAX,
    )
    .ok()?
    .unwrap_or(RUN_JOB_MINUTES_DEFAULT);
    let cwd = optional_cwd(obj).ok()?;
    let net = optional_net(obj)?;
    if cwd.is_none() && !net.is_empty() {
        return None;
    }
    Some(vec![
        name.to_owned(),
        command.to_owned(),
        minutes.to_string(),
        cwd.unwrap_or_default().to_owned(),
        net.to_owned(),
    ])
}

#[cfg(test)]
#[path = "input_job_tests.rs"]
mod tests;
