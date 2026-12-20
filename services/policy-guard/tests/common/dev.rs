use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;
use guard_proto::guard::v1::{ExecuteRequest, HeadProbe, ToolRiskInfo};
use policy_guard::clients::{ClientError, Executor};
use serde_json::{json, Value};

use super::{new_id, Seed};

pub const CODE_HOST: &str = "code.example.org";
pub const OWNER: &str = "team";
pub const REPO: &str = "app";
pub const REPO_KEY: &str = "code.example.org/team/app";
pub const BRANCH: &str = "feature-x";
pub const COMMIT_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
pub const COMMIT_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

#[derive(Default)]
pub struct DevRoles {
    roles: Mutex<HashMap<String, (String, String)>>,
    head_sha_arg: Mutex<Option<String>>,
}

impl DevRoles {
    pub fn set(&self, tool_id: &str, role: &str) {
        let entry = (role.to_string(), CODE_HOST.to_string());
        self.roles.lock().unwrap().insert(tool_id.into(), entry);
    }

    pub fn set_head_sha_arg(&self, name: Option<&str>) {
        *self.head_sha_arg.lock().unwrap() = name.map(str::to_string);
    }

    pub fn apply(&self, mut info: ToolRiskInfo) -> ToolRiskInfo {
        if let Some((role, host)) = self.roles.lock().unwrap().get(&info.tool_id) {
            info.dev_role.clone_from(role);
            info.code_web_host.clone_from(host);
            let names = [("owner", "owner"), ("repo", "repo"), ("head", "head")];
            info.dev_args = names
                .into_iter()
                .chain([("base", "base"), ("number", "number")])
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            let pinned_arg = self.head_sha_arg.lock().unwrap().clone();
            if let Some(name) = pinned_arg.filter(|_| role == "merge_pr") {
                info.dev_args.insert("head_sha".into(), name);
            }
            info.head_probe = Some(if role == "merge_pr" {
                probe(
                    PULL_PROBE,
                    r#"{"n":"$number","owner":"$owner","repo":"$repo"}"#,
                )
            } else {
                probe(
                    BRANCH_PROBE,
                    r#"{"branch":"$head","owner":"$owner","repo":"$repo"}"#,
                )
            });
            let base = probe(
                BASE_PROBE,
                r#"{"branch":"$base","owner":"$owner","repo":"$repo"}"#,
            );
            info.base_probe = Some(base);
        }
        info
    }
}

pub const BRANCH_PROBE: &str = "get_branch";
pub const PULL_PROBE: &str = "get_pull";
pub const BASE_PROBE: &str = "get_base";

fn probe(tool: &str, args: &str) -> HeadProbe {
    let pull = tool == PULL_PROBE;
    HeadProbe {
        mcp_tool: tool.into(),
        args_json: args.into(),
        sha_pointer: if pull { "/head/sha" } else { "/commit/sha" }.into(),
        ref_pointer: if pull { "/head/ref" } else { "" }.into(),
        base_ref_pointer: if pull { "/base/ref" } else { "" }.into(),
    }
}

#[must_use]
pub fn runner_answer(body: &Value) -> Vec<u8> {
    json!({"isError": false, "text": body.to_string(), "droppedParts": 0})
        .to_string()
        .into_bytes()
}

#[derive(Default)]
pub struct RecordingExec {
    pub sent: Mutex<Vec<ExecuteRequest>>,
    answers: Mutex<HashMap<String, Result<Vec<u8>, ClientError>>>,
}

impl RecordingExec {
    pub fn answer(&self, tool: &str, answer: Result<Vec<u8>, ClientError>) {
        self.answers.lock().unwrap().insert(tool.into(), answer);
    }

    pub fn commit(&self, tool: &str, sha: &str) {
        self.answer(tool, Ok(runner_answer(&json!({"commit": {"sha": sha}}))));
    }

    pub fn pull(&self, sha: &str, head_ref: &str, base_ref: &str) {
        let body = json!({"head": {"sha": sha, "ref": head_ref}, "base": {"ref": base_ref}});
        self.answer(PULL_PROBE, Ok(runner_answer(&body)));
    }

    pub fn names(&self) -> Vec<String> {
        let sent = self.sent.lock().unwrap();
        sent.iter()
            .map(|r| envelope(r)["params"]["name"].as_str().unwrap().into())
            .collect()
    }
}

#[must_use]
pub fn envelope(req: &ExecuteRequest) -> Value {
    serde_json::from_slice(&req.request_body).unwrap()
}

#[async_trait]
impl Executor for RecordingExec {
    async fn execute(&self, req: ExecuteRequest) -> Result<Vec<u8>, ClientError> {
        let name = envelope(&req)["params"]["name"]
            .as_str()
            .unwrap()
            .to_string();
        self.sent.lock().unwrap().push(req);
        let found = self.answers.lock().unwrap().get(&name).cloned();
        found.unwrap_or_else(|| Ok(runner_answer(&json!({"done": true}))))
    }
}

pub const OTHER_TENANT: &str = "01J00000000000000000000099";

pub struct LinkedItem {
    pub user: String,
    pub state: &'static str,
    pub pinned: Option<&'static str>,
    pub pr: (&'static str, i32),
}

#[must_use]
pub fn pr_arguments() -> Vec<u8> {
    format!(r#"{{"head":"{BRANCH}","owner":"{OWNER}","repo":"{REPO}"}}"#).into_bytes()
}

impl Seed {
    pub async fn add_linked_item(&self, item: &LinkedItem) -> String {
        let id = new_id();
        let mut tx = self.tx().await;
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(&item.user)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SET LOCAL ROLE runtime_owner")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO runtime.work_item (id, user_id, title, state, owner_agent_id, \
             ref_kind, ref_value, ref_source, pr_repo_key, pr_number, done_at) \
             VALUES ($1::text, $2::text, 't', $3, $4::text, \
             CASE WHEN $5::text IS NULL THEN NULL ELSE 'git_commit' END, $5, \
             CASE WHEN $5::text IS NULL THEN NULL ELSE 'self' END, $6, $7, \
             CASE WHEN $3 = 'done' THEN now() END)",
        )
        .bind(&id)
        .bind(&item.user)
        .bind(item.state)
        .bind(&self.agent)
        .bind(item.pinned)
        .bind(item.pr.0)
        .bind(item.pr.1)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        id
    }

    pub async fn require_gate(&self, required: bool) {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value) \
             VALUES ($1::text, 'agent', $2::text, 'require_gate', to_jsonb($3::boolean)) \
             ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value",
        )
        .bind(&self.user)
        .bind(&self.agent)
        .bind(required)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn user_require_gate(&self, required: bool) {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value) \
             VALUES ($1::text, 'user', '', 'require_gate', to_jsonb($2::boolean)) \
             ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value",
        )
        .bind(&self.user)
        .bind(required)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn add_plan(&self, status: &str) -> String {
        self.add_plan_at(status, REPO_KEY).await
    }

    pub async fn add_plan_at(&self, status: &str, repo_key: &str) -> String {
        let id = new_id();
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, status, \
             request, goal, branch, base_ref) VALUES ($1::text, $2::text, $3::text, $4, \
             'team/app', $5, 'r', 'g', $6, 'main')",
        )
        .bind(&id)
        .bind(&self.user)
        .bind(&self.agent)
        .bind(repo_key)
        .bind(status)
        .bind(BRANCH)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        id
    }

    pub async fn set_plan_status(&self, plan: &str, status: &str) {
        let mut tx = self.tx().await;
        sqlx::query("UPDATE runtime.plan SET status = $2 WHERE id = $1::text")
            .bind(plan)
            .bind(status)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn set_gate(&self, plan: &str, state: &str, commit: &str, acked: bool) {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO runtime.plan_gate (plan_id, user_id, commit_sha, state, clauses, \
             acked_commit) VALUES ($1::text, $2::text, $3, $4, '[]'::jsonb, \
             CASE WHEN $5 THEN $3 END) ON CONFLICT (plan_id) DO UPDATE SET \
             commit_sha = EXCLUDED.commit_sha, state = EXCLUDED.state, \
             acked_commit = EXCLUDED.acked_commit",
        )
        .bind(plan)
        .bind(&self.user)
        .bind(commit)
        .bind(state)
        .bind(acked)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn set_gate_base(&self, plan: &str, sha: &str) {
        let mut tx = self.tx().await;
        sqlx::query("UPDATE runtime.plan_gate SET remote_base_sha = $2 WHERE plan_id = $1::text")
            .bind(plan)
            .bind(sha)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn set_pr_approval(&self, open_pr: Option<&str>, merge_pr: Option<&str>) {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO policy.pr_approval_setting (user_id, open_pr, merge_pr) \
             VALUES ($1::text, $2, $3) ON CONFLICT (user_id) DO UPDATE SET \
             open_pr = EXCLUDED.open_pr, merge_pr = EXCLUDED.merge_pr",
        )
        .bind(&self.user)
        .bind(open_pr)
        .bind(merge_pr)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn try_set_pr_approval(
        &self,
        open_pr: Option<&str>,
        merge_pr: Option<&str>,
    ) -> Result<(), sqlx::Error> {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO policy.pr_approval_setting (user_id, open_pr, merge_pr) \
             VALUES ($1::text, $2, $3) ON CONFLICT (user_id) DO UPDATE SET \
             open_pr = EXCLUDED.open_pr, merge_pr = EXCLUDED.merge_pr",
        )
        .bind(&self.user)
        .bind(open_pr)
        .bind(merge_pr)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }

    pub async fn pr_setting_row(&self) -> Option<(Option<String>, Option<String>)> {
        let mut tx = self.tx().await;
        let row = sqlx::query_as(
            "SELECT open_pr, merge_pr FROM policy.pr_approval_setting WHERE user_id = $1::text",
        )
        .bind(&self.user)
        .fetch_optional(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        row
    }

    pub async fn approval_pr_row(
        &self,
        approval_id: &str,
    ) -> (Option<String>, bool, Option<String>, bool, Option<String>) {
        let mut tx = self.tx().await;
        let row = sqlx::query_as(
            "SELECT pr_stage, pr_ask_once, pr_gate_commit, convertible, not_convertible_reason \
             FROM policy.approval WHERE id = $1::text",
        )
        .bind(approval_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        row
    }

    pub async fn pr_notices(&self) -> Vec<(String, String, Option<String>, Option<String>)> {
        let mut tx = self.tx().await;
        let rows = sqlx::query_as(
            "SELECT role, reason, repo_key, branch FROM policy.pr_block_notice ORDER BY id",
        )
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        rows
    }

    pub async fn cleanup_dev(&self) {
        for table in [
            "policy.pr_block_notice",
            "policy.pr_approval_setting",
            "runtime.plan",
            "runtime.dev_setting",
        ] {
            let mut tx = self.tx().await;
            sqlx::query(sqlx::AssertSqlSafe(format!("DELETE FROM {table}")))
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        }
        for user in [self.user.as_str(), OTHER_TENANT] {
            let mut tx = self.tx().await;
            sqlx::query("SELECT set_config('app.user_id', $1, true)")
                .bind(user)
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query("SET LOCAL ROLE runtime_owner")
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query("DELETE FROM runtime.work_item WHERE owner_agent_id = $1::text")
                .bind(&self.agent)
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        }
        self.cleanup().await;
    }
}
