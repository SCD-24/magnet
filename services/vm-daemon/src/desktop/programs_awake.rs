//! `keep_program_awake`: asks whether an agent's named program is still running. The Computer
//! Runtime keeps the check-in times; the daemon only answers and changes nothing in the VM.

use serde_json::json;
use token_verify::input::{program_name_ok, KEEP_AWAKE_MINUTES_CODEC_MAX, KEEP_AWAKE_MINUTES_MIN};

use super::input::{bad_input, InputOutput};
use super::programs::{json_output, State};
use super::DesktopManager;
use crate::error::DesktopError;

/// Checks `name` is a valid program name.
pub(super) fn parse_name(name: &str) -> Result<&str, DesktopError> {
    if program_name_ok(name) {
        Ok(name)
    } else {
        Err(bad_input("malformed input arguments"))
    }
}

/// Checks `minutes` is plain decimal digits within the codec's range.
fn parse_minutes(minutes: &str) -> Result<i64, DesktopError> {
    minutes
        .chars()
        .all(|c| c.is_ascii_digit())
        .then(|| minutes.parse::<i64>().ok())
        .flatten()
        .filter(|m| (KEEP_AWAKE_MINUTES_MIN..=KEEP_AWAKE_MINUTES_CODEC_MAX).contains(m))
        .ok_or_else(|| bad_input("malformed input arguments"))
}

impl DesktopManager {
    /// Answers `{name, running}` for the agent's program `name`; an unknown or ended program is
    /// `running: false`. Validates `minutes` but does not use it. A job is refused: its life is
    /// its minutes.
    pub(super) async fn keep_program_awake(
        &self,
        id: &str,
        name: &str,
        minutes: &str,
    ) -> Result<InputOutput, DesktopError> {
        let name = parse_name(name)?;
        parse_minutes(minutes)?;
        if self.job_names(id).await?.contains(name) {
            return Err(bad_input("job_not_extendable"));
        }
        let loaded = self.loaded_programs(id).await?;
        let running = loaded
            .iter()
            .any(|p| p.name == name && p.state == State::Running);
        Ok(json_output(&json!({"name": name, "running": running})))
    }
}
