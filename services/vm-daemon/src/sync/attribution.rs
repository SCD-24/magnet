//! Which agent a change is credited to.
//!
//! A writer whose uid is an agent's is credited, wherever it wrote: the server refuses an
//! agent's write into another agent's folder, and that refusal is meant. Without an agent writer
//! (root, a non-agent uid, or no writer known: inotify reports the file owner, or nothing for a
//! delete), a path inside `agents/<id>/` is credited to agent `<id>` when it has a user on this
//! VM, since the server refuses that folder to any other agent. Everything else falls back to the
//! default agent.

use super::Syncer;

/// The folder holding the agents' own folders, relative to the shared root.
const AGENTS_DIR: &str = "agents/";

/// The agent whose folder `agents/<id>/` holds `rel` (relative to the shared root), if any.
/// `agents`, `agents/<id>` and `agents/<id>/` themselves are inside no agent's folder.
pub(super) fn folder_agent(rel: &str) -> Option<&str> {
    let (id, rest) = rel.strip_prefix(AGENTS_DIR)?.split_once('/')?;
    (!id.is_empty() && !rest.is_empty()).then_some(id)
}

/// The folder of `agent`, relative to the shared root, with its trailing `/`.
pub(super) fn own_folder(agent: &str) -> String {
    format!("{AGENTS_DIR}{agent}/")
}

impl Syncer {
    /// The agent a change of `rel` by `uid` is credited to: the agent of `uid`, else the agent
    /// whose folder holds `rel`, else the default agent.
    pub(super) fn attribute(&self, uid: Option<u32>, rel: &str) -> Option<String> {
        self.writer_agent(uid)
            .or_else(|| self.folder_owner(rel))
            .or_else(|| self.default_agent())
    }

    /// The agent a move of `from` to `to` by `uid` is credited to: as [`Self::attribute`], with
    /// the folder of `to` before the folder of `from` (the moved file lives at `to`, and a
    /// failed move uploads it there as a new file, credited by `to`).
    pub(super) fn attribute_move(&self, uid: Option<u32>, from: &str, to: &str) -> Option<String> {
        self.writer_agent(uid)
            .or_else(|| self.folder_owner(to))
            .or_else(|| self.folder_owner(from))
            .or_else(|| self.default_agent())
    }

    fn writer_agent(&self, uid: Option<u32>) -> Option<String> {
        uid.and_then(|u| self.agents.agent_for_uid(u))
    }

    /// The agent whose folder holds `rel`, when that agent has a user on this VM.
    fn folder_owner(&self, rel: &str) -> Option<String> {
        folder_agent(rel)
            .filter(|id| self.agents.has_agent(id))
            .map(str::to_string)
    }
}
