use sqlx::Row;

use super::{Store, Tx};
use crate::eval::room_chain::{ChainScope, RoomChainFacts, TaskRoom};
use crate::eval::STAGE_TAINT;

const TASK_ROOM_SQL: &str = "SELECT r.id::text AS room_id, t.correlation_id::text AS chain_id \
     FROM runtime.task t \
     JOIN event_log.event e ON e.task_id = t.id AND e.user_id = t.user_id \
       AND e.type = 'task.created' AND e.source = 'agent-runtime' AND e.trust = 'system' \
     JOIN runtime.room r ON r.id::text = e.payload->>'threadId' AND r.user_id = t.user_id \
     WHERE t.id = $1::text AND t.correlation_id IS NOT NULL LIMIT 1";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskRoomRow {
    pub room_id: String,
    pub chain_id: String,
    pub members: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChainScopeRow {
    pub user_id: String,
    pub room_id: String,
    pub chain_id: String,
    pub expired: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomChainRow {
    pub task: TaskRoomRow,
    pub scope: Option<ChainScopeRow>,
}

impl RoomChainRow {
    #[must_use]
    pub fn facts<'a>(&'a self, user_id: &'a str) -> RoomChainFacts<'a> {
        RoomChainFacts {
            task: TaskRoom {
                user_id,
                room_id: &self.task.room_id,
                chain_id: &self.task.chain_id,
                members: &self.task.members,
            },
            scope: self.scope.as_ref().map(|s| ChainScope {
                user_id: &s.user_id,
                room_id: &s.room_id,
                chain_id: &s.chain_id,
                expired: s.expired,
            }),
        }
    }
}

impl Store {
    pub async fn room_chain(
        &self,
        user_id: &str,
        task_id: &str,
    ) -> Result<Option<RoomChainRow>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let Some(task) = task_room_in(&mut tx, task_id).await? else {
            tx.rollback().await?;
            return Ok(None);
        };
        let scope = scope_in(&mut tx, &task.room_id, &task.chain_id).await?;
        tx.rollback().await?;
        Ok(Some(RoomChainRow { task, scope }))
    }
}

async fn task_room_in(tx: &mut Tx, task_id: &str) -> Result<Option<TaskRoomRow>, sqlx::Error> {
    let row = sqlx::query(TASK_ROOM_SQL)
        .bind(task_id)
        .fetch_optional(&mut **tx)
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let room_id: String = row.try_get("room_id")?;
    let members = sqlx::query(
        "SELECT agent_id::text AS agent_id FROM runtime.room_member \
         WHERE room_id = $1::text ORDER BY agent_id",
    )
    .bind(&room_id)
    .fetch_all(&mut **tx)
    .await?;
    Ok(Some(TaskRoomRow {
        room_id,
        chain_id: row.try_get("chain_id")?,
        members: members
            .iter()
            .map(|m| m.try_get("agent_id"))
            .collect::<Result<_, _>>()?,
    }))
}

async fn scope_in(
    tx: &mut Tx,
    room_id: &str,
    chain_id: &str,
) -> Result<Option<ChainScopeRow>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT user_id::text AS user_id, room_id::text AS room_id, chain_id::text AS chain_id, \
         (expires_at <= now()) AS expired FROM policy.room_chain_approval \
         WHERE room_id = $1::text AND chain_id = $2::text ORDER BY expires_at DESC LIMIT 1",
    )
    .bind(room_id)
    .bind(chain_id)
    .fetch_optional(&mut **tx)
    .await?;
    row.map(|r| {
        Ok(ChainScopeRow {
            user_id: r.try_get("user_id")?,
            room_id: r.try_get("room_id")?,
            chain_id: r.try_get("chain_id")?,
            expired: r.try_get("expired")?,
        })
    })
    .transpose()
}

pub async fn record_room_chain_scope(tx: &mut Tx, approval_id: &str) -> Result<bool, sqlx::Error> {
    let Some(task_id) = consumed_message_task(tx, approval_id).await? else {
        return Ok(false);
    };
    let Some(task) = task_room_in(tx, &task_id).await? else {
        return Ok(false);
    };
    let res = sqlx::query(
        "INSERT INTO policy.room_chain_approval \
         (approval_id, user_id, room_id, chain_id, expires_at) \
         SELECT id, user_id, $2::text, $3::text, expires_at FROM policy.approval \
         WHERE id = $1::text ON CONFLICT (approval_id) DO NOTHING",
    )
    .bind(approval_id)
    .bind(&task.room_id)
    .bind(&task.chain_id)
    .execute(&mut **tx)
    .await?;
    Ok(res.rows_affected() == 1)
}

async fn consumed_message_task(
    tx: &mut Tx,
    approval_id: &str,
) -> Result<Option<String>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT task_id::text AS task_id FROM policy.approval WHERE id = $1::text \
         AND status = 'consumed' AND action->>'kind' = 'MESSAGE' AND task_id IS NOT NULL \
         AND (SELECT d.stage FROM policy.policy_decision d WHERE d.request_id = approval.request_id \
              AND d.outcome = 'ask' ORDER BY d.id DESC LIMIT 1) = $2",
    )
    .bind(approval_id)
    .bind(STAGE_TAINT)
    .fetch_optional(&mut **tx)
    .await?;
    row.map(|r| r.try_get("task_id")).transpose()
}
