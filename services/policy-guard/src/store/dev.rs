use sqlx::Row;

use super::{Store, Tx};
use guard_proto::guard::v1::RefUpdate;

use crate::eval::pr::{BranchGate, PrChoice, PushPlan};

const NOTICE_KEEP_DAYS: i32 = 30;
const PUSH_KEEP_DAYS: i32 = 90;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentGate {
    pub require_gate: bool,
    pub force_with_lease: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PrApproval {
    pub open_pr: Option<PrChoice>,
    pub merge_pr: Option<PrChoice>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalPr {
    pub stage: Option<String>,
    pub gate_commit: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct PrBlockNotice<'a> {
    pub id: &'a str,
    pub user_id: &'a str,
    pub agent_id: &'a str,
    pub role: &'a str,
    pub reason: &'a str,
    pub repo_key: Option<&'a str>,
    pub branch: Option<&'a str>,
}

fn choice_text(choice: Option<PrChoice>) -> Option<&'static str> {
    choice.map(|c| match c {
        PrChoice::Ask => "ask",
        PrChoice::Auto => "auto",
    })
}

fn push_plan(r: &sqlx::postgres::PgRow) -> Result<PushPlan, sqlx::Error> {
    Ok(PushPlan {
        repo_key: r.try_get("repo_key")?,
        plan_agent_id: r.try_get("plan_agent_id")?,
        branch: r.try_get("branch")?,
        base_ref: r.try_get("base_ref")?,
        status: r.try_get("status")?,
        gate_commit: r.try_get("gate_commit")?,
    })
}

fn no_answer() -> sqlx::Error {
    sqlx::Error::RowNotFound
}

impl Store {
    pub async fn dev_branch_gate(
        &self,
        user_id: &str,
        agent_id: &str,
        repo_key: &str,
        branch: &str,
        fold_case: bool,
    ) -> Result<BranchGate, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row = sqlx::query(
            "SELECT plan_id, plan_agent_id, plan_status, base_ref, required, gate_state, \
             gate_commit, gate_acked, gate_remote_base \
             FROM policy.dev_branch_gate($1::text, $2::text, $3::text, $4)",
        )
        .bind(agent_id)
        .bind(repo_key)
        .bind(branch)
        .bind(fold_case)
        .fetch_optional(&mut *tx)
        .await?;
        tx.rollback().await?;
        let r = row.ok_or_else(no_answer)?;
        Ok(BranchGate {
            required: r.try_get("required")?,
            plan_id: r.try_get("plan_id")?,
            plan_agent_id: r.try_get("plan_agent_id")?,
            plan_status: r.try_get("plan_status")?,
            base_ref: r.try_get("base_ref")?,
            gate_state: r.try_get("gate_state")?,
            gate_commit: r.try_get("gate_commit")?,
            gate_acked: r.try_get::<Option<bool>, _>("gate_acked")?.unwrap_or(false),
            gate_remote_base: r.try_get("gate_remote_base")?,
        })
    }

    pub async fn dev_agent_gate(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<AgentGate, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row: Option<(bool, bool)> = sqlx::query_as(
            "SELECT require_gate, force_with_lease FROM policy.dev_agent_gate($1::text)",
        )
        .bind(agent_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.rollback().await?;
        let (require_gate, force_with_lease) = row.ok_or_else(no_answer)?;
        Ok(AgentGate {
            require_gate,
            force_with_lease,
        })
    }

    pub async fn dev_any_gate(&self, user_id: &str) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let (any,): (Option<bool>,) = sqlx::query_as("SELECT policy.dev_any_gate()")
            .fetch_one(&mut *tx)
            .await?;
        tx.rollback().await?;
        any.ok_or_else(no_answer)
    }

    pub async fn work_item_pr_refs(
        &self,
        user_id: &str,
        repo_key: &str,
        number: i32,
    ) -> Result<Vec<String>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let refs =
            sqlx::query_scalar("SELECT * FROM policy.work_item_pr_refs($1::text, $2::integer)")
                .bind(repo_key)
                .bind(number)
                .fetch_all(&mut *tx)
                .await;
        tx.rollback().await?;
        refs
    }

    pub async fn pr_approval(&self, user_id: &str) -> Result<PrApproval, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let read = Self::pr_approval_in(&mut tx, user_id).await;
        tx.rollback().await?;
        read
    }

    pub async fn pr_approval_in(tx: &mut Tx, user_id: &str) -> Result<PrApproval, sqlx::Error> {
        let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT open_pr, merge_pr FROM policy.pr_approval_setting WHERE user_id = $1::text",
        )
        .bind(user_id)
        .fetch_optional(&mut **tx)
        .await?;
        let (open, merge) = row.unwrap_or_default();
        Ok(PrApproval {
            open_pr: PrChoice::parse(open.as_deref()),
            merge_pr: PrChoice::parse(merge.as_deref()),
        })
    }

    pub async fn set_pr_approval(
        tx: &mut Tx,
        user_id: &str,
        setting: PrApproval,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO policy.pr_approval_setting (user_id, open_pr, merge_pr) \
             VALUES ($1::text, $2, $3) ON CONFLICT (user_id) DO UPDATE SET \
             open_pr = EXCLUDED.open_pr, merge_pr = EXCLUDED.merge_pr, updated_at = now()",
        )
        .bind(user_id)
        .bind(choice_text(setting.open_pr))
        .bind(choice_text(setting.merge_pr))
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    pub async fn approval_pr(
        &self,
        user_id: &str,
        request_id: &str,
    ) -> Result<Option<ApprovalPr>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT pr_stage, pr_gate_commit FROM policy.approval WHERE request_id = $1::text \
             ORDER BY id DESC LIMIT 1",
        )
        .bind(request_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.rollback().await?;
        Ok(row.map(|(stage, gate_commit)| ApprovalPr { stage, gate_commit }))
    }

    pub async fn insert_pr_block_notice(&self, n: &PrBlockNotice<'_>) -> Result<(), sqlx::Error> {
        let mut tx = self.begin(n.user_id).await?;
        sqlx::query(
            "INSERT INTO policy.pr_block_notice (id, user_id, agent_id, role, reason, repo_key, \
             branch) VALUES ($1::text, $2::text, $3::text, $4, $5, $6, $7)",
        )
        .bind(n.id)
        .bind(n.user_id)
        .bind(n.agent_id)
        .bind(n.role)
        .bind(n.reason)
        .bind(n.repo_key)
        .bind(n.branch)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM policy.pr_block_notice WHERE user_id = $1::text \
             AND at < now() - make_interval(days => $2)",
        )
        .bind(n.user_id)
        .bind(NOTICE_KEEP_DAYS)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }

    pub async fn dev_push_plans(
        &self,
        user_id: &str,
        agent_id: &str,
        host: &str,
    ) -> Result<Vec<PushPlan>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let rows = sqlx::query(
            "SELECT repo_key, plan_agent_id, branch, base_ref, status, gate_commit \
             FROM policy.dev_push_plans($1::text, $2::text)",
        )
        .bind(agent_id)
        .bind(host)
        .fetch_all(&mut *tx)
        .await?;
        tx.rollback().await?;
        rows.iter().map(push_plan).collect()
    }

    pub async fn dev_plan_hosts(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Vec<String>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let rows = sqlx::query_scalar("SELECT policy.dev_plan_hosts($1::text)")
            .bind(agent_id)
            .fetch_all(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(rows)
    }

    pub async fn insert_observed_pushes(
        &self,
        user_id: &str,
        agent_id: &str,
        repo_key: &str,
        refs: &[RefUpdate],
    ) -> Result<(), sqlx::Error> {
        let ids: Vec<String> = refs
            .iter()
            .map(|_| ulid::Ulid::generate().to_string())
            .collect();
        let column = |f: fn(&RefUpdate) -> &str| refs.iter().map(f).collect::<Vec<_>>();
        let mut tx = self.begin(user_id).await?;
        sqlx::query(
            "INSERT INTO policy.observed_push (id, user_id, agent_id, repo_key, ref, old_sha, \
             new_sha) SELECT i, $2::text, $3::text, $4, r, o, n \
             FROM unnest($1::text[], $5::text[], $6::text[], $7::text[]) AS u(i, r, o, n)",
        )
        .bind(&ids)
        .bind(user_id)
        .bind(agent_id)
        .bind(repo_key)
        .bind(column(|r| &r.r#ref))
        .bind(column(|r| &r.old_sha))
        .bind(column(|r| &r.new_sha))
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM policy.observed_push WHERE user_id = $1::text \
             AND at < now() - make_interval(days => $2)",
        )
        .bind(user_id)
        .bind(PUSH_KEEP_DAYS)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }

    pub async fn pushed(
        &self,
        user_id: &str,
        (repo_key, fold_case): (&str, bool),
        branch: &str,
        sha: &str,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let found = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM policy.observed_push WHERE user_id = $1::text \
             AND ref = 'refs/heads/' || $3 AND new_sha = $4 \
             AND (repo_key = $2 OR ($5 AND lower(repo_key) = lower($2))))",
        )
        .bind(user_id)
        .bind(repo_key)
        .bind(branch)
        .bind(sha)
        .bind(fold_case)
        .fetch_one(&mut *tx)
        .await?;
        tx.rollback().await?;
        Ok(found)
    }
}
