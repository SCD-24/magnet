//! Where in the shared folder an agent may write: its own folder `agents/<agent_id>/`, and
//! `rooms/<room_id>/` of a room it is a current member of (the room not archived). Nothing
//! else: not the shared root, a user folder, another agent's folder, `uploads/`, nor the bare
//! `agents` and `rooms` entries. `files@1` write, edit and delete always apply this rule; the VM
//! sync RPCs apply it unless `SHARED_SYNC_WRITE_SCOPE` is `off`. Users (platform-api) are not
//! held to it.

use async_trait::async_trait;

use super::SharedError;
use crate::files::folder_of;

/// Name of the top-level folder that holds every room's folder.
const ROOMS: &str = "rooms";

/// Whether the VM sync RPCs hold writes to [`check_write`] (`SHARED_SYNC_WRITE_SCOPE`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SyncWriteScope {
    /// Any normalised path is accepted (an operator's escape hatch).
    Off,
    /// Put, commit, move (both ends) and delete are refused outside [`check_write`].
    #[default]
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

/// Where a stored, normalised path lies for one agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteTarget<'a> {
    /// Inside the agent's own folder `agents/<agent_id>/` (the bare folder excluded).
    Own,
    /// Inside `rooms/<room_id>/` (the bare room folder excluded); allowed while the agent is a
    /// member of that room.
    Room(&'a str),
    /// Anywhere else: never allowed.
    Outside,
}

/// Where `path` lies for `agent_id`; reads nothing.
#[must_use]
pub fn write_target<'a>(agent_id: &str, path: &'a str) -> WriteTarget<'a> {
    if path.starts_with(&folder_of(agent_id)) {
        return WriteTarget::Own;
    }
    let room = path
        .strip_prefix(ROOMS)
        .and_then(|rest| rest.strip_prefix('/'))
        .and_then(|rest| rest.split_once('/'))
        .filter(|(id, rest)| !id.is_empty() && !rest.is_empty());
    match room {
        Some((id, _)) => WriteTarget::Room(id),
        None => WriteTarget::Outside,
    }
}

/// Answers whether an agent is a current member of a non-archived room of its user.
#[async_trait]
pub trait RoomMembership: Send + Sync {
    /// Whether `agent_id` is a member of `room_id`, a non-archived room of `user_id`.
    async fn agent_in_room(
        &self,
        user_id: &str,
        agent_id: &str,
        room_id: &str,
    ) -> Result<bool, SharedError>;
}

/// The write scope of agents: `Ok` when `agent_id` of `user_id` may write the stored, normalised
/// `path`, [`SharedError::OutsideAgentFolder`] when it may not. Fails closed: when the
/// membership of a room cannot be read, the write is refused with that backend error (so a VM
/// retries it instead of moving the file aside).
pub async fn check_write<M: RoomMembership + ?Sized>(
    members: &M,
    user_id: &str,
    agent_id: &str,
    path: &str,
) -> Result<(), SharedError> {
    let member = match write_target(agent_id, path) {
        WriteTarget::Own => true,
        WriteTarget::Room(room) => members.agent_in_room(user_id, agent_id, room).await?,
        WriteTarget::Outside => false,
    };
    if member {
        Ok(())
    } else {
        Err(SharedError::OutsideAgentFolder)
    }
}
