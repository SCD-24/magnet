//! Reads for the destination gate and its approval cards.

use crate::store::{Store, Tx};

/// For agent `$1`, host `$2`, task `$3`: whether an allowlist entry covers the host, and whether an
/// unexpired grant covers it in the task's own run while that run is live. Kept apart from
/// `EGRESS_ALLOWED_SQL` because the proxy knows no run and high-risk actions ignore grants.
const DESTINATION_FACTS_SQL: &str = "SELECT EXISTS (SELECT 1 FROM policy.destination_allow \
     WHERE host = $2 AND (agent_id IS NULL OR agent_id = $1::text)), \
     EXISTS (SELECT 1 FROM policy.run_grant WHERE agent_id = $1::text AND host = $2 \
     AND expires_at > now() AND policy.run_is_live(run_id) AND run_id = \
     (SELECT run_id::text FROM policy.task_principal(($3::text)::public.ulid)))";

/// The run of task `$1`.
const TASK_RUN_SQL: &str =
    "SELECT run_id::text FROM policy.task_principal(($1::text)::public.ulid)";

/// Whether run `$1` of the transaction's user still has an unfinished task.
const RUN_LIVE_SQL: &str = "SELECT policy.run_is_live($1)";

/// The most recent unfinished task of agent `$1` that has a run.
const OPEN_RUN_SQL: &str = "SELECT task_id, run_id FROM policy.agent_open_run($1)";

/// Whether tool ids `$1` include one that can reach private data.
const PRIVATE_DATA_TOOL_SQL: &str = "SELECT policy.has_private_data_tool($1)";

/// The pending, unexpired egress approval of agent `$1` for tool ref `$2`, destination `$3` and
/// run `$4`.
const PENDING_EGRESS_SQL: &str = "SELECT id::text FROM policy.approval \
     WHERE agent_id = $1::text AND status = 'pending' AND expires_at > now() \
     AND action->>'tool_ref' = $2 AND action->>'destination' = $3 \
     AND action->'arguments'->>'run_id' = $4 ORDER BY id DESC LIMIT 1";

/// Whether the user denied an egress approval of agent `$1` for tool ref `$2`, destination `$3` and
/// run `$4`. An expired approval is not a denial.
const DENIED_EGRESS_SQL: &str = "SELECT EXISTS (SELECT 1 FROM policy.approval \
     WHERE agent_id = $1::text AND status = 'denied' \
     AND action->>'tool_ref' = $2 AND action->>'destination' = $3 \
     AND action->'arguments'->>'run_id' = $4)";

impl Store {
    /// `(allowlisted, granted)` for the normalized `host`: whether an allowlist entry covers
    /// `agent_id`, and whether a live grant covers it in the run of `task_id`.
    pub async fn destination_facts(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
        host: &str,
    ) -> Result<(bool, bool), sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let facts = sqlx::query_as(DESTINATION_FACTS_SQL)
            .bind(agent_id)
            .bind(host)
            .bind(task_id)
            .fetch_one(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(facts)
    }

    /// The run of `task_id`; `None` for an unknown task or one without a run.
    pub async fn task_run(&self, task_id: &str) -> Result<Option<String>, sqlx::Error> {
        let row: Option<(Option<String>,)> = sqlx::query_as(TASK_RUN_SQL)
            .bind(task_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.and_then(|(run,)| run))
    }

    /// True while `run_id` of `user_id` still has an unfinished task.
    pub async fn run_is_live(&self, user_id: &str, run_id: &str) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let (live,): (bool,) = sqlx::query_as(RUN_LIVE_SQL)
            .bind(run_id)
            .fetch_one(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(live)
    }

    /// `(task_id, run_id)` of the agent's most recent unfinished task that has a run.
    pub async fn open_run(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Option<(String, String)>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row = sqlx::query_as(OPEN_RUN_SQL)
            .bind(agent_id)
            .fetch_optional(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(row)
    }

    /// True when any of `tool_ids` can reach private data, by the tool catalogue. An id the
    /// catalogue does not know for this user counts as private.
    pub async fn has_private_data_tool(
        &self,
        user_id: &str,
        tool_ids: &[String],
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let (private,): (bool,) = sqlx::query_as(PRIVATE_DATA_TOOL_SQL)
            .bind(tool_ids)
            .fetch_one(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(private)
    }

    /// Inside `tx`: the pending egress approval of `agent_id` for `tool_ref`, `destination` and
    /// `run_id`, if any.
    pub async fn pending_egress_approval(
        tx: &mut Tx,
        agent_id: &str,
        (tool_ref, destination, run_id): (&str, &str, &str),
    ) -> Result<Option<String>, sqlx::Error> {
        let row: Option<(String,)> = sqlx::query_as(PENDING_EGRESS_SQL)
            .bind(agent_id)
            .bind(tool_ref)
            .bind(destination)
            .bind(run_id)
            .fetch_optional(&mut **tx)
            .await?;
        Ok(row.map(|(id,)| id))
    }

    /// Inside `tx`: whether `agent_id` has a denied egress approval for `tool_ref`, `destination`
    /// and `run_id`.
    pub async fn egress_was_denied(
        tx: &mut Tx,
        agent_id: &str,
        (tool_ref, destination, run_id): (&str, &str, &str),
    ) -> Result<bool, sqlx::Error> {
        let (denied,): (bool,) = sqlx::query_as(DENIED_EGRESS_SQL)
            .bind(agent_id)
            .bind(tool_ref)
            .bind(destination)
            .bind(run_id)
            .fetch_one(&mut **tx)
            .await?;
        Ok(denied)
    }
}
