//! Sub-agent lookups through the `SECURITY DEFINER` functions of migration 0147 (the Guard role
//! has no access to `runtime.sub_agent`).

use serde_json::Value;
use sqlx::Row;

use super::Store;

/// The sub-agent whose child task a proposal runs in.
#[derive(Debug, Clone, PartialEq)]
pub struct SubAgentRow {
    /// Sub-agent id.
    pub id: String,
    /// Depth below the user's task (1 for a direct child).
    pub depth: i32,
    /// Root task of the tree.
    pub root_task_id: String,
    /// Frozen tool ceiling: `[{tool_id, actions}]`.
    pub tools_ceiling: Value,
    /// Frozen skills.
    pub skills: Value,
    /// The plan the sub-agent was started for; `None` when it has no plan link.
    pub plan_id: Option<String>,
    /// The plan task the sub-agent was started for.
    pub plan_task_id: Option<String>,
    /// The review the sub-agent was started for: set only on the reviewer the runtime starts.
    pub review_id: Option<String>,
    /// `workspace` when the sub-agent has a working folder of its own, else `none`.
    pub isolation: String,
    /// The working folder (`~/.sub-agents/<id>`); `None` while it is not recorded.
    pub workspace_path: Option<String>,
}

impl Store {
    /// The sub-agent whose child task is `task_id`; `None` for an ordinary task.
    pub async fn task_sub_agent(
        &self,
        user_id: &str,
        task_id: &str,
    ) -> Result<Option<SubAgentRow>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row = sqlx::query(
            "SELECT sub_agent_id::text AS id, depth, root_task_id::text AS root, \
             tools_ceiling, skills, plan_id::text AS plan_id, plan_task_id, \
             review_id::text AS review_id, isolation, workspace_path \
             FROM policy.task_sub_agent(($1::text)::public.ulid)",
        )
        .bind(task_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.rollback().await?;
        row.map(|r| {
            Ok(SubAgentRow {
                id: r.try_get("id")?,
                depth: r.try_get("depth")?,
                root_task_id: r.try_get("root")?,
                tools_ceiling: r.try_get("tools_ceiling")?,
                skills: r.try_get("skills")?,
                plan_id: r.try_get("plan_id")?,
                plan_task_id: r.try_get("plan_task_id")?,
                review_id: r.try_get("review_id")?,
                isolation: r.try_get("isolation")?,
                workspace_path: r.try_get("workspace_path")?,
            })
        })
        .transpose()
    }

    /// Sub-agents still running under `root_task_id`.
    pub async fn running_sub_agent_count(
        &self,
        user_id: &str,
        root_task_id: &str,
    ) -> Result<i32, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let (n,): (i32,) =
            sqlx::query_as("SELECT policy.running_sub_agent_count(($1::text)::public.ulid)")
                .bind(root_task_id)
                .fetch_one(&mut *tx)
                .await?;
        tx.rollback().await?;
        Ok(n)
    }

    /// Sub-agents ever created under `root_task_id`: every status, every depth.
    pub async fn total_sub_agent_count(
        &self,
        user_id: &str,
        root_task_id: &str,
    ) -> Result<i32, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let (n,): (i32,) =
            sqlx::query_as("SELECT policy.total_sub_agent_count(($1::text)::public.ulid)")
                .bind(root_task_id)
                .fetch_one(&mut *tx)
                .await?;
        tx.rollback().await?;
        Ok(n)
    }

    /// Claims the root task's desktop for `sub_agent_id`; true when it holds it (now or before).
    pub async fn claim_desktop(
        &self,
        user_id: &str,
        root_task_id: &str,
        sub_agent_id: &str,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let (ok,): (bool,) = sqlx::query_as(
            "SELECT policy.claim_desktop(($1::text)::public.ulid, ($2::text)::public.ulid)",
        )
        .bind(root_task_id)
        .bind(sub_agent_id)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(ok)
    }
}
