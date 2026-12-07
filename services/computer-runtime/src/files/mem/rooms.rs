//! Room membership for the in-memory stores: what `computer.agent_in_room` would answer.

use std::collections::HashSet;
use std::sync::Mutex;

use async_trait::async_trait;

use super::MemFiles;
use crate::shared::{RoomMembership, SharedError};

#[derive(Default)]
struct Inner {
    /// `(user, agent, room)` of every current membership.
    members: HashSet<(String, String, String)>,
    /// `(user, room)` of every archived room.
    archived: HashSet<(String, String)>,
    /// Whether every lookup fails, as when the database is unreachable.
    failing: bool,
}

/// In-memory room memberships with the rules of `computer.agent_in_room`: a member of a room of
/// the same user that is not archived.
#[derive(Default)]
pub struct MemRooms(Mutex<Inner>);

/// `(user, agent, room)` as owned strings.
fn key(user_id: &str, agent_id: &str, room_id: &str) -> (String, String, String) {
    (user_id.into(), agent_id.into(), room_id.into())
}

impl MemRooms {
    /// Makes `agent_id` a member of `room_id` of `user_id`.
    pub fn join(&self, user_id: &str, agent_id: &str, room_id: &str) {
        let k = key(user_id, agent_id, room_id);
        self.0.lock().unwrap().members.insert(k);
    }

    /// Ends that membership.
    pub fn leave(&self, user_id: &str, agent_id: &str, room_id: &str) {
        let k = key(user_id, agent_id, room_id);
        self.0.lock().unwrap().members.remove(&k);
    }

    /// Archives `room_id` of `user_id`.
    pub fn archive(&self, user_id: &str, room_id: &str) {
        let k = (user_id.to_string(), room_id.to_string());
        self.0.lock().unwrap().archived.insert(k);
    }

    /// Makes every lookup fail (`true`) or answer again (`false`).
    pub fn fail(&self, failing: bool) {
        self.0.lock().unwrap().failing = failing;
    }
}

#[async_trait]
impl RoomMembership for MemRooms {
    async fn agent_in_room(
        &self,
        user_id: &str,
        agent_id: &str,
        room_id: &str,
    ) -> Result<bool, SharedError> {
        let g = self.0.lock().unwrap();
        if g.failing {
            return Err(SharedError::Backend("room lookup failed".into()));
        }
        let archived = g.archived.contains(&(user_id.into(), room_id.into()));
        Ok(!archived && g.members.contains(&key(user_id, agent_id, room_id)))
    }
}

impl MemFiles {
    /// The room memberships this store answers with.
    #[must_use]
    pub fn rooms(&self) -> &MemRooms {
        &self.1
    }
}

#[async_trait]
impl RoomMembership for MemFiles {
    async fn agent_in_room(
        &self,
        user_id: &str,
        agent_id: &str,
        room_id: &str,
    ) -> Result<bool, SharedError> {
        self.1.agent_in_room(user_id, agent_id, room_id).await
    }
}
