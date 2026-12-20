use serde_json::Value;
use sqlx::Row;

use super::Store;

const FACTS_SQL: &str =
    "SELECT agent_id, kind, event_filter, prompt, now_s, has_grant, spec_hash, \
     created_at, expires_at, commands, hosts, limits, revoked_at \
     FROM policy.routine_grant_facts($1::text)";

#[derive(Debug, Clone, PartialEq)]
pub struct StoredGrant {
    pub spec_hash: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub commands: Value,
    pub hosts: Value,
    pub limits: Value,
    pub revoked_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RoutineGrantFacts {
    pub agent_id: String,
    pub kind: String,
    pub event_filter: Option<Value>,
    pub prompt: String,
    pub now_s: i64,
    pub grant: Option<StoredGrant>,
}

const ORIGIN_SQL: &str =
    "SELECT origin, resolved FROM policy.task_routine_origin(($1::text)::public.ulid)";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoutineOrigin {
    Routine(String),
    None,
    Unresolved,
}

impl Store {
    pub async fn routine_origin(
        &self,
        user_id: &str,
        task_id: &str,
    ) -> Result<RoutineOrigin, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row: Option<(Option<String>, bool)> = sqlx::query_as(ORIGIN_SQL)
            .bind(task_id)
            .fetch_optional(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(match row {
            Some((Some(routine), _)) => RoutineOrigin::Routine(routine),
            Some((None, true)) => RoutineOrigin::None,
            _ => RoutineOrigin::Unresolved,
        })
    }

    pub async fn routine_grant_facts(
        &self,
        user_id: &str,
        routine_id: &str,
    ) -> Result<Option<RoutineGrantFacts>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row = sqlx::query(FACTS_SQL)
            .bind(routine_id)
            .fetch_optional(&mut *tx)
            .await?;
        tx.rollback().await?;
        row.map(|r| {
            let grant = if r.try_get::<bool, _>("has_grant")? {
                Some(StoredGrant {
                    spec_hash: r.try_get("spec_hash")?,
                    created_at: r.try_get("created_at")?,
                    expires_at: r.try_get("expires_at")?,
                    commands: r.try_get("commands")?,
                    hosts: r.try_get("hosts")?,
                    limits: r.try_get("limits")?,
                    revoked_at: r.try_get("revoked_at")?,
                })
            } else {
                None
            };
            Ok(RoutineGrantFacts {
                agent_id: r.try_get("agent_id")?,
                kind: r.try_get("kind")?,
                event_filter: r.try_get("event_filter")?,
                prompt: r.try_get("prompt")?,
                now_s: r.try_get("now_s")?,
                grant,
            })
        })
        .transpose()
    }
}
