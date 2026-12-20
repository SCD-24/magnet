use sqlx::Row;

use super::{Store, Tx};
use crate::eval::room_delegate::{DelegationRoom, RoomDelegationFacts};

const TASK_ROOM_SQL: &str = "SELECT r.id::text AS room_id, r.lead_agent_id::text AS lead \
     FROM runtime.task t \
     JOIN event_log.event e ON e.task_id = t.id AND e.user_id = t.user_id \
       AND e.type = 'task.created' AND e.source = 'agent-runtime' AND e.trust = 'system' \
     JOIN runtime.room r ON r.id::text = e.payload->>'threadId' AND r.user_id = t.user_id \
     WHERE t.id = $1::text LIMIT 1";
const ROOM_MEMBERS_SQL: &str = "SELECT agent_id::text AS agent_id FROM runtime.room_member \
     WHERE room_id = $1::text ORDER BY agent_id";
const TASK_PARENT_SQL: &str =
    "SELECT parent_task_id::text AS parent FROM runtime.task WHERE id = $1::text";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelegationRoomRow {
    pub lead: Option<String>,
    pub members: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomDelegationRow {
    pub room: Option<DelegationRoomRow>,
    pub parent_in_room: bool,
}

impl RoomDelegationRow {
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
