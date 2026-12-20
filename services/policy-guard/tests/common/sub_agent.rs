use guard_proto::guard::v1::{ActionKind, ActionRequest};
use policy_guard::config::SPAWN_SUBAGENT_TOOL_REF;

use super::room::delegated_task;
use super::{new_id, Seed, MESSAGE_TEXT_SHA256};

const FIRST_DEPTH: i32 = 1;

const INSERT_SUB_AGENT: &str = "INSERT INTO runtime.sub_agent \
     (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id, \
     depth, name, brief, tools_ceiling, skills, isolation, workspace_path, status) \
     VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8, 'n', 'b', \
     $9::jsonb, '[]'::jsonb, 'none', NULL, 'running')";

const INSERT_LINKED_SUB_AGENT: &str = "INSERT INTO runtime.sub_agent \
     (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id, \
     depth, name, brief, tools_ceiling, skills, isolation, workspace_path, status, plan_id, \
     plan_task_id, review_id) \
     VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8, 'n', 'b', \
     $9::jsonb, '[]'::jsonb, 'none', NULL, 'running', $10::text, $11, $12::text)";

const INSERT_WORKSPACE_SUB_AGENT: &str = "INSERT INTO runtime.sub_agent \
     (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id, \
     depth, name, brief, tools_ceiling, skills, isolation, workspace_path, status, \
     workspace_state) \
     VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8, 'n', 'b', \
     $9::jsonb, '[]'::jsonb, 'workspace', $10, 'running', $11)";

const END_SUB_AGENT: &str = "UPDATE runtime.sub_agent SET status = $2, ended_at = now() \
     WHERE id = $1::text AND status = 'running'";

pub fn tool_entry(tool_id: &str, actions: &[&str]) -> String {
    let actions: Vec<String> = actions.iter().map(|a| format!("\"{a}\"")).collect();
    format!(
        r#"{{"actions":[{}],"tool_id":"{tool_id}"}}"#,
        actions.join(",")
    )
}

pub fn tool_list(entries: &[String]) -> String {
    format!("[{}]", entries.join(","))
}

pub struct SubAgent {
    pub id: String,
    pub task: Seed,
    pub depth: i32,
    root: String,
    parent_task: String,
    parent_sub: Option<String>,
}

impl SubAgent {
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

    pub async fn spawned(parent: &Seed, above: Option<&Self>, ceiling: &str) -> Self {
        let sub = Self::child_task(parent, above).await;
        sub.insert(ceiling).await;
        sub
    }
}

pub async fn cleanup(seed: &Seed) {
    let mut tx = seed.tx().await;
    sqlx::query("DELETE FROM runtime.sub_agent")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    seed.cleanup().await;
}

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

pub fn spawn_request_with_repo(seed: &Seed, tools: &str, repo: &str) -> ActionRequest {
    let arguments = format!(
        r#"{{"brief_sha256":"{MESSAGE_TEXT_SHA256}","isolation":null,"name_sha256":"{MESSAGE_TEXT_SHA256}","repo":"{repo}","skills":[],"tools":{tools}}}"#
    );
    ActionRequest {
        arguments: arguments.into_bytes(),
        ..spawn_request(seed, tools)
    }
}
