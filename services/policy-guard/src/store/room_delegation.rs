//! The room facts of a delegating task: the room it runs in (its current lead and members) and
//! whether its parent task is a room task. Resolved from the guard's own database, never from the
//! caller, the same way as the room-chain facts ([`super::room_chain`]) but whatever the task's
//! chain: a room task need not be in a conversation chain (a keep-awake check task is not).

use sqlx::Row;

use super::{Store, Tx};
use crate::eval::room_delegate::{DelegationRoom, RoomDelegationFacts};

/// The room of task `$1` and its current lead (NULL when the room has none): the thread of the
/// task's own `task.created` event (written by agent-runtime as a system event) when that thread
/// is one of the user's rooms. No row when the task is not a room task.
const TASK_ROOM_SQL: &str = "SELECT r.id::text AS room_id, r.lead_agent_id::text AS lead \
     FROM runtime.task t \
     JOIN event_log.event e ON e.task_id = t.id AND e.user_id = t.user_id \
       AND e.type = 'task.created' AND e.source = 'agent-runtime' AND e.trust = 'system' \
     JOIN runtime.room r ON r.id::text = e.payload->>'threadId' AND r.user_id = t.user_id \
     WHERE t.id = $1::text LIMIT 1";
/// Agent ids of the members of room `$1`.
const ROOM_MEMBERS_SQL: &str = "SELECT agent_id::text AS agent_id FROM runtime.room_member \
     WHERE room_id = $1::text ORDER BY agent_id";
/// The parent task of task `$1` (NULL for a task that was not delegated).
const TASK_PARENT_SQL: &str =
    "SELECT parent_task_id::text AS parent FROM runtime.task WHERE id = $1::text";

/// The room a delegating task runs in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelegationRoomRow {
    /// The room's current lead, if any.
    pub lead: Option<String>,
    /// Agent ids of the room's current members.
    pub members: Vec<String>,
}

/// The room facts of one delegating task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomDelegationRow {
    /// The task's room; `None` when the task is not a room task.
    pub room: Option<DelegationRoomRow>,
    /// True when the task's parent task is a room task.
    pub parent_in_room: bool,
}

impl RoomDelegationRow {
    /// The evaluation facts of this row.
    #[must_use]
    pub fn facts(&self) -> RoomDelegationFacts<'_> {
        RoomDelegationFacts {
            room: self.room.as_ref().map(|r| DelegationRoom {
                lead: r.lead.as_deref(),
                members: &r.members,
            }),
            parent_in_room: self.parent_in_room,
        }
    }
}

impl Store {
    /// The room facts of delegating task `task_id` for `user_id`. Any error is returned, never
    /// read as "not in a room".
    pub async fn room_delegation(
        &self,
        user_id: &str,
        task_id: &str,
    ) -> Result<RoomDelegationRow, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let room = delegation_room_in(&mut tx, task_id).await?;
        let parent_in_room = parent_in_room_in(&mut tx, task_id).await?;
        tx.rollback().await?;
        Ok(RoomDelegationRow {
            room,
            parent_in_room,
        })
    }
}

/// The task's room with its current lead and members, inside `tx`.
async fn delegation_room_in(
    tx: &mut Tx,
    task_id: &str,
) -> Result<Option<DelegationRoomRow>, sqlx::Error> {
    let row = sqlx::query(TASK_ROOM_SQL)
        .bind(task_id)
        .fetch_optional(&mut **tx)
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let room_id: String = row.try_get("room_id")?;
    let members = sqlx::query(ROOM_MEMBERS_SQL)
        .bind(&room_id)
        .fetch_all(&mut **tx)
        .await?;
    Ok(Some(DelegationRoomRow {
        lead: row.try_get("lead")?,
        members: members
            .iter()
            .map(|m| m.try_get("agent_id"))
            .collect::<Result<_, _>>()?,
    }))
}

/// Whether the task's parent task is a room task, inside `tx`.
async fn parent_in_room_in(tx: &mut Tx, task_id: &str) -> Result<bool, sqlx::Error> {
    let row = sqlx::query(TASK_PARENT_SQL)
        .bind(task_id)
        .fetch_optional(&mut **tx)
        .await?;
    let parent: Option<String> = row.map(|r| r.try_get("parent")).transpose()?.flatten();
    let Some(parent) = parent else {
        return Ok(false);
    };
    let room = sqlx::query(TASK_ROOM_SQL)
        .bind(parent)
        .fetch_optional(&mut **tx)
        .await?;
    Ok(room.is_some())
}
