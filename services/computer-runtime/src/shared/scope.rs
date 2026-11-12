//! Where in the shared folder an agent may write: the shared root and its own folder
//! `agents/<agent_id>/`, never another agent's folder. `files@1` write and delete always apply
//! this rule; the VM sync RPCs apply it when `SHARED_SYNC_WRITE_SCOPE` is `enforce`.

use crate::files::folder_of;

/// Name of the top-level folder that holds every agent's folder.
const AGENTS: &str = "agents";

/// Whether the VM sync RPCs hold writes to [`may_write`] (`SHARED_SYNC_WRITE_SCOPE`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SyncWriteScope {
    /// Any normalised path is accepted, as before the rule existed.
    #[default]
    Off,
    /// Put, commit, move (both ends) and delete are refused outside [`may_write`].
    Enforce,
}

impl SyncWriteScope {
    /// The scope named `raw` (`off` or `enforce`); `None` for anything else.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "off" => Some(Self::Off),
            "enforce" => Some(Self::Enforce),
            _ => None,
        }
    }
}

/// Whether `agent_id` may write the stored, normalised `path`: anything outside `agents`, or
/// inside its own folder. The `agents` entry itself, a file or folder directly under it other
/// than the own folder's contents (the bare own folder included), and another agent's folder
/// are refused.
#[must_use]
pub fn may_write(agent_id: &str, path: &str) -> bool {
    let in_agents = path == AGENTS || path.starts_with(&format!("{AGENTS}/"));
    !in_agents || path.starts_with(&folder_of(agent_id))
}
