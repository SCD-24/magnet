use serde_json::Value;
use sqlx::Row;

use super::Store;

const RECORDED_PROGRAM_SQL: &str = "SELECT user_id::text AS user_id, agent_id::text AS agent_id, \
     name, command, desktop, args, restart_count, \
     floor(extract(epoch FROM restarts_window_start))::bigint AS restarts_window_start \
     FROM computer.vm_program \
     WHERE user_id = ($1::text)::public.ulid AND agent_id = ($2::text)::public.ulid \
     AND name = $3 AND command = $4 ORDER BY created_at DESC LIMIT 1";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedProgram {
    pub user_id: String,
    pub agent_id: String,
    pub name: String,
    pub command: String,
    pub desktop: bool,
    pub args: Value,
    pub restart_count: i32,
    pub restarts_window_start: Option<i64>,
}

impl Store {
    pub async fn recorded_program(
        &self,
        user_id: &str,
        agent_id: &str,
        name: &str,
        command: &str,
    ) -> Result<Option<RecordedProgram>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row = sqlx::query(RECORDED_PROGRAM_SQL)
            .bind(user_id)
            .bind(agent_id)
            .bind(name)
            .bind(command)
            .fetch_optional(&mut *tx)
            .await?;
        tx.rollback().await?;
        row.map(|r| {
            Ok(RecordedProgram {
                user_id: r.try_get("user_id")?,
                agent_id: r.try_get("agent_id")?,
                name: r.try_get("name")?,
                command: r.try_get("command")?,
                desktop: r.try_get("desktop")?,
                args: r.try_get("args")?,
                restart_count: r.try_get("restart_count")?,
                restarts_window_start: r.try_get("restarts_window_start")?,
            })
        })
        .transpose()
    }
}
