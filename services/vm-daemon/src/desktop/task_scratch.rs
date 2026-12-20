use std::path::PathBuf;

use super::input::{is_ulid, user_name, validate_agent};
use super::session::{DesktopManager, MAX_AGENT_UID, MIN_AGENT_UID};
use crate::error::DesktopError;
use crate::host::HostError;
use crate::sync::safe_fs::{self, Removal};

const SCRATCH_DIR: &str = "scratch";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScratchCleared {
    Removed,
    Missing,
    Refused,
}

fn validate_task(task_id: &str) -> Result<(), DesktopError> {
    if is_ulid(task_id) {
        Ok(())
    } else {
        Err(DesktopError::InvalidArgument(
            "task_id must be a ULID".into(),
        ))
    }
}

fn agent_uid(uid: u32) -> bool {
    (MIN_AGENT_UID..=MAX_AGENT_UID).contains(&uid)
}

impl DesktopManager {
    pub async fn clear_task_scratch(
        &self,
        agent_id: &str,
        task_id: &str,
    ) -> Result<ScratchCleared, DesktopError> {
        let user = user_name(&validate_agent(agent_id)?);
        validate_task(task_id)?;
        let root = PathBuf::from(&self.cfg.home_root);
        let task = task_id.to_owned();
        let walk = move || safe_fs::remove_owned(&root, &user, SCRATCH_DIR, &task, agent_uid);
        let done = tokio::task::spawn_blocking(walk).await;
        let done = done.map_err(|e| DesktopError::Host(HostError(e.to_string())))?;
        match done {
            Ok(Removal::Removed) => Ok(ScratchCleared::Removed),
            Ok(Removal::Missing) => Ok(ScratchCleared::Missing),
            Err(e) if safe_fs::is_refused(&e) => {
                tracing::warn!(agent_id, task_id, error = %e, "task scratch refused");
                Ok(ScratchCleared::Refused)
            }
            Err(e) => Err(DesktopError::Host(HostError(format!(
                "cannot remove the task scratch: {e}"
            )))),
        }
    }
}
