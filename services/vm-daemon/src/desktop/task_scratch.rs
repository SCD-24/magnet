//! A task's scratch folder, `~/scratch/<task_id>` in the agent's home: removed once the task ended,
//! on the Computer Runtime's word. The daemon removes it as root, so the walk never follows a
//! symlink the agent planted ([`safe_fs::remove_owned`]) and enters only the agent's own
//! directories.

use std::path::PathBuf;

use super::input::{is_ulid, user_name, validate_agent};
use super::session::{DesktopManager, MAX_AGENT_UID, MIN_AGENT_UID};
use crate::error::DesktopError;
use crate::host::HostError;
use crate::sync::safe_fs::{self, Removal};

/// The folder of the agent's home that holds its tasks' scratch folders.
const SCRATCH_DIR: &str = "scratch";

/// What clearing a task's scratch folder found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScratchCleared {
    /// The folder was there and is gone now.
    Removed,
    /// There was no home, no `~/scratch` or no folder of the task.
    Missing,
    /// The home or `~/scratch` is a symlink, not a directory or not the agent's, or the folder
    /// holds what the walk will not enter; nothing more was removed.
    Refused,
}

/// Validates a `task_id`: an uppercase ULID, so it is one plain name in `~/scratch`.
fn validate_task(task_id: &str) -> Result<(), DesktopError> {
    if is_ulid(task_id) {
        Ok(())
    } else {
        Err(DesktopError::InvalidArgument(
            "task_id must be a ULID".into(),
        ))
    }
}

/// Whether `uid` can be an agent's: a home owned by any other uid is never walked.
fn agent_uid(uid: u32) -> bool {
    (MIN_AGENT_UID..=MAX_AGENT_UID).contains(&uid)
}

impl DesktopManager {
    /// Removes `~/scratch/<task_id>` of the agent `agent_id` with everything in it. The walk runs
    /// on a blocking thread; an I/O failure is an error, a refusal [`ScratchCleared::Refused`].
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
