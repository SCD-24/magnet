use async_trait::async_trait;

use super::SharedError;
use crate::files::folder_of;

const ROOMS: &str = "rooms";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SyncWriteScope {
    Off,
    #[default]
    Enforce,
}

impl SyncWriteScope {
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "off" => Some(Self::Off),
            "enforce" => Some(Self::Enforce),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteTarget<'a> {
    Own,
    Room(&'a str),
    Outside,
}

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

#[async_trait]
pub trait RoomMembership: Send + Sync {
    async fn agent_in_room(
        &self,
        user_id: &str,
        agent_id: &str,
        room_id: &str,
    ) -> Result<bool, SharedError>;
}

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
