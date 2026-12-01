//! What the Guard reads of a routine and its grant (#860 F3): the spec the grant is bound to, the
//! user's newest grant of the routine and the database clock. One `SECURITY DEFINER` answer
//! (`policy.routine_grant_facts`), because the Guard's role has no read on `scheduling`. Runs under
//! the user's row-level security, so another user's routine reads as absent.

use serde_json::Value;
use sqlx::Row;

use super::Store;

/// The routine `$1` of the tenant in `app.user_id`; no row when there is none.
const FACTS_SQL: &str =
    "SELECT agent_id, kind, event_filter, prompt, now_s, has_grant, spec_hash, \
     created_at, expires_at, commands, hosts, limits, revoked_at \
     FROM policy.routine_grant_facts($1::text)";

/// One grant row as stored; its JSON columns are parsed, strictly, by the evaluation.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredGrant {
    /// `routineSpecHash` of the routine when the user granted.
    pub spec_hash: String,
    /// Epoch seconds, set by the database clock when the grant was issued.
    pub created_at: i64,
    /// Epoch seconds.
    pub expires_at: i64,
    /// The command entries.
    pub commands: Value,
    /// The hosts the grant names (enforced by the egress proxy, not here).
    pub hosts: Value,
    /// The run caps.
    pub limits: Value,
    /// Epoch seconds when the user revoked or replaced the grant; `None` while it is active.
    pub revoked_at: Option<i64>,
}

/// A routine's spec, its newest grant (the active one when there is one) and the database clock.
#[derive(Debug, Clone, PartialEq)]
pub struct RoutineGrantFacts {
    /// The routine's agent.
    pub agent_id: String,
    /// `schedule` or `event`.
    pub kind: String,
    /// The event routine's filter.
    pub event_filter: Option<Value>,
    /// The routine's prompt.
    pub prompt: String,
    /// Decision time: the database clock, in epoch seconds. Never the agent's or the request's.
    pub now_s: i64,
    /// The newest grant; `None` when the routine never had one.
    pub grant: Option<StoredGrant>,
}

/// The routine a task runs for or descends from (`policy.task_routine_origin`, migration 0304).
const ORIGIN_SQL: &str =
    "SELECT origin, resolved FROM policy.task_routine_origin(($1::text)::public.ulid)";

/// Which routine a task belongs to, as far as the store can tell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoutineOrigin {
    /// The task runs for, or descends from, this routine.
    Routine(String),
    /// The task and every ancestor have no routine: not a routine's work.
    None,
    /// The task or an ancestor row could not be read, or the chain is too deep: unknown.
    Unresolved,
}

impl Store {
    /// The routine `task_id` of `user_id` runs for or descends from. A task of a routine's run
    /// answers with the routine; a delegated child, a sub-agent's task or a wake of such a task
    /// answers with the origin its creator copied, else the first ancestor that has one. A task or
    /// ancestor row that cannot be read is `Unresolved`, never `None`.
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

    /// The facts of `routine_id` for `user_id`; `None` when the user has no such routine.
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
