//! Seeding of sub-agents (`runtime.sub_agent`, migration 0147) and their spawn proposals, shaped as
//! agent-runtime writes them (`services/agent-runtime/src/sub-agent-insert.ts`).

use guard_proto::guard::v1::{ActionKind, ActionRequest};
use policy_guard::config::SPAWN_SUBAGENT_TOOL_REF;

use super::room::delegated_task;
use super::{new_id, Seed, MESSAGE_TEXT_SHA256};

/// Depth of a sub-agent spawned by a user's task.
const FIRST_DEPTH: i32 = 1;

/// The runtime's insert, with the ceiling and skills as the JSON text it binds.
const INSERT_SUB_AGENT: &str = "INSERT INTO runtime.sub_agent \
     (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id, \
     depth, name, brief, tools_ceiling, skills, isolation, workspace_path, status) \
     VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8, 'n', 'b', \
     $9::jsonb, '[]'::jsonb, 'none', NULL, 'running')";

/// The runtime's insert of a sub-agent started for a plan: [`INSERT_SUB_AGENT`] plus the plan,
/// plan task and review it was started for.
const INSERT_LINKED_SUB_AGENT: &str = "INSERT INTO runtime.sub_agent \
     (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id, \
     depth, name, brief, tools_ceiling, skills, isolation, workspace_path, status, plan_id, \
     plan_task_id, review_id) \
     VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8, 'n', 'b', \
     $9::jsonb, '[]'::jsonb, 'none', NULL, 'running', $10::text, $11, $12::text)";

/// The runtime's insert of a sub-agent with a working folder of its own: [`INSERT_SUB_AGENT`] with
/// isolation `workspace`, the folder (NULL while it is not recorded) and its state (the columns of
/// migration 0190).
const INSERT_WORKSPACE_SUB_AGENT: &str = "INSERT INTO runtime.sub_agent \
     (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id, \
     depth, name, brief, tools_ceiling, skills, isolation, workspace_path, status, \
     workspace_state) \
     VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8, 'n', 'b', \
     $9::jsonb, '[]'::jsonb, 'workspace', $10, 'running', $11)";

/// The runtime's end of a sub-agent (`END_ONE` of `sub-agent-lifecycle.ts`).
const END_SUB_AGENT: &str = "UPDATE runtime.sub_agent SET status = $2, ended_at = now() \
     WHERE id = $1::text AND status = 'running'";

/// One tool of a ceiling or of a spawn request, in canonical JSON: `{"actions":[..],"tool_id":..}`.
pub fn tool_entry(tool_id: &str, actions: &[&str]) -> String {
    let actions: Vec<String> = actions.iter().map(|a| format!("\"{a}\"")).collect();
    format!(
        r#"{{"actions":[{}],"tool_id":"{tool_id}"}}"#,
        actions.join(",")
    )
}

/// The JSON array of `entries` (each from [`tool_entry`], sorted by tool id as the runtime does).
pub fn tool_list(entries: &[String]) -> String {
    format!("[{}]", entries.join(","))
}

/// A spawned child task and the sub-agent it belongs to; the row exists once [`Self::insert`] ran.
pub struct SubAgent {
    /// Sub-agent id.
    pub id: String,
    /// The child task, owned by the parent's agent.
    pub task: Seed,
    /// Depth below the user's task.
    pub depth: i32,
    root: String,
    parent_task: String,
    parent_sub: Option<String>,
}

impl SubAgent {
    /// The child task a spawn from `parent`'s task creates, as `createDelegatedTask` writes it:
    /// same agent, linked to the parent, one delegation deeper, in the tree's chain, on its own
    /// thread. `above` is the parent's own sub-agent when the parent is a child task itself.
    /// No `runtime.sub_agent` row yet: until [`Self::insert`] the task is an ordinary one.
    pub async fn child_task(parent: &Seed, above: Option<&Self>) -> Self {
        let depth = above.map_or(FIRST_DEPTH, |a| a.depth + 1);
        let root = above.map_or_else(|| parent.task.clone(), |a| a.root.clone());
        let task = delegated_task(parent, &parent.agent, Some(&root), depth).await;
        Self {
            id: new_id(),
            task,
            depth,
            root,
            parent_task: parent.task.clone(),
            parent_sub: above.map(|a| a.id.clone()),
        }
    }

    /// Writes the running sub-agent row with frozen ceiling `ceiling` (from [`tool_list`]).
    pub async fn insert(&self, ceiling: &str) {
        let mut tx = self.task.tx().await;
        sqlx::query(INSERT_SUB_AGENT)
            .bind(&self.id)
            .bind(&self.task.user)
            .bind(&self.task.agent)
            .bind(&self.parent_task)
            .bind(&self.root)
            .bind(&self.task.task)
            .bind(&self.parent_sub)
            .bind(self.depth)
            .bind(ceiling)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    /// Writes the running sub-agent row as [`Self::insert`] does, with the plan, plan task and
    /// review it was started for.
    pub async fn insert_linked(
        &self,
        ceiling: &str,
        plan_id: Option<&str>,
        plan_task_id: Option<&str>,
        review_id: Option<&str>,
    ) {
        let mut tx = self.task.tx().await;
        sqlx::query(INSERT_LINKED_SUB_AGENT)
            .bind(&self.id)
            .bind(&self.task.user)
            .bind(&self.task.agent)
            .bind(&self.parent_task)
            .bind(&self.root)
            .bind(&self.task.task)
            .bind(&self.parent_sub)
            .bind(self.depth)
            .bind(ceiling)
            .bind(plan_id)
            .bind(plan_task_id)
            .bind(review_id)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    /// Writes the running sub-agent row as [`Self::insert`] does, with isolation `workspace`: its
    /// folder `workspace_path` (`None` while it is not recorded) and `workspace_state` (`ready`,
    /// or `pending` for a row without a path).
    pub async fn insert_workspace(
        &self,
        ceiling: &str,
        workspace_path: Option<&str>,
        workspace_state: &str,
    ) {
        let mut tx = self.task.tx().await;
        sqlx::query(INSERT_WORKSPACE_SUB_AGENT)
            .bind(&self.id)
            .bind(&self.task.user)
            .bind(&self.task.agent)
            .bind(&self.parent_task)
            .bind(&self.root)
            .bind(&self.task.task)
            .bind(&self.parent_sub)
            .bind(self.depth)
            .bind(ceiling)
            .bind(workspace_path)
            .bind(workspace_state)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    /// Ends the running sub-agent with `status` (`completed`, `failed`, `timed_out`, `cancelled`).
    pub async fn end(&self, status: &str) {
        let mut tx = self.task.tx().await;
        let ended = sqlx::query(END_SUB_AGENT)
            .bind(&self.id)
            .bind(status)
            .execute(&mut *tx)
            .await
            .unwrap();
        assert_eq!(ended.rows_affected(), 1);
        tx.commit().await.unwrap();
    }

    /// A running sub-agent of `parent`'s task with `ceiling`: the child task and its row.
    pub async fn spawned(parent: &Seed, above: Option<&Self>, ceiling: &str) -> Self {
        let sub = Self::child_task(parent, above).await;
        sub.insert(ceiling).await;
        sub
    }
}

/// Removes every sub-agent row of `seed`'s user, then the rows `Seed::cleanup` removes.
pub async fn cleanup(seed: &Seed) {
    let mut tx = seed.tx().await;
    sqlx::query("DELETE FROM runtime.sub_agent")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    seed.cleanup().await;
}

/// A `SPAWN_SUBAGENT` of `seed`'s task asking for `tools` (from [`tool_list`]), as agent-runtime
/// proposes it: only the hashes of the brief and name, and the parent agent as destination.
pub fn spawn_request(seed: &Seed, tools: &str) -> ActionRequest {
    let arguments = format!(
        r#"{{"brief_sha256":"{MESSAGE_TEXT_SHA256}","isolation":null,"name_sha256":"{MESSAGE_TEXT_SHA256}","skills":[],"tools":{tools}}}"#
    );
    ActionRequest {
        kind: ActionKind::SpawnSubagent as i32,
        tool_ref: SPAWN_SUBAGENT_TOOL_REF.into(),
        arguments: arguments.into_bytes(),
        destination: format!("agent:{}", seed.agent),
        credential_handle: String::new(),
        ..seed.request()
    }
}

/// [`spawn_request`] with `repo` in the arguments, the keys kept in canonical order (`repo` is a
/// plain path: it is written as it is, without JSON escaping).
pub fn spawn_request_with_repo(seed: &Seed, tools: &str, repo: &str) -> ActionRequest {
    let arguments = format!(
        r#"{{"brief_sha256":"{MESSAGE_TEXT_SHA256}","isolation":null,"name_sha256":"{MESSAGE_TEXT_SHA256}","repo":"{repo}","skills":[],"tools":{tools}}}"#
    );
    ActionRequest {
        arguments: arguments.into_bytes(),
        ..spawn_request(seed, tools)
    }
}
