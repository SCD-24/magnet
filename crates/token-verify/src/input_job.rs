use serde_json::Value;

use crate::input::{
    optional_int, program_name_ok, PROGRAM_COMMAND_MAX_CHARS, PROGRAM_COMMAND_MIN_CHARS,
};
use crate::input_exec::{optional_cwd, optional_net};

pub const RUN_JOB_MINUTES_MIN: i64 = 1;
pub const RUN_JOB_MINUTES_DEFAULT: i64 = 30;
pub const RUN_JOB_MINUTES_CODEC_MAX: i64 = 120;

const RUN_JOB_KEYS: [&str; 5] = ["name", "command", "minutes", "cwd", "net"];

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
