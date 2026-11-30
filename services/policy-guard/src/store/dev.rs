//! Dev gate and pull-request facts. The runtime tables are read only through the `SECURITY
//! DEFINER` functions of migration 0201 (the Guard role has no read on them); the policy tables of
//! migration 0198 are the Guard's own. Zero rows never mean "not required": every read that gives
//! no row is an error, and the caller fails closed.

use sqlx::Row;

use super::{Store, Tx};
use guard_proto::guard::v1::RefUpdate;

use crate::eval::pr::{BranchGate, PrChoice, PushPlan};

/// Days a pull-request block notice is kept.
const NOTICE_KEEP_DAYS: i32 = 30;
/// Days an observed push is kept.
const PUSH_KEEP_DAYS: i32 = 90;

/// The calling agent's dev settings (`policy.dev_agent_gate`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentGate {
    /// Whether the agent requires the dev gate.
    pub require_gate: bool,
    /// Whether a push may use force-with-lease.
    pub force_with_lease: bool,
}

/// What the user chose for opening and merging a pull request; `None` is unset.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PrApproval {
    /// Opening a pull request.
    pub open_pr: Option<PrChoice>,
    /// Merging a pull request.
    pub merge_pr: Option<PrChoice>,
}

/// The pull-request marks stored on an approval.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalPr {
    /// The role of the stage that raised it; `None` for any other approval.
    pub stage: Option<String>,
    /// The gate commit it was given on.
    pub gate_commit: Option<String>,
}

/// One reason a pull-request step of an unattended task was held back.
#[derive(Debug, Clone, Copy)]
pub struct PrBlockNotice<'a> {
    /// Notice id (ULID).
    pub id: &'a str,
    /// Owning user.
    pub user_id: &'a str,
    /// The agent whose call was blocked.
    pub agent_id: &'a str,
    /// `open_pr` or `merge_pr`.
    pub role: &'a str,
    /// The block's reason.
    pub reason: &'a str,
    /// The repository's key, when readable.
    pub repo_key: Option<&'a str>,
    /// The head branch, when readable.
    pub branch: Option<&'a str>,
}

/// The stored text of a choice.
fn choice_text(choice: Option<PrChoice>) -> Option<&'static str> {
    choice.map(|c| match c {
        PrChoice::Ask => "ask",
        PrChoice::Auto => "auto",
    })
}

/// One row of `policy.dev_push_plans`.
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

/// The error of a read that gave no answer.
fn no_answer() -> sqlx::Error {
    sqlx::Error::RowNotFound
}

impl Store {
    /// The gate of the plan `branch` of `repo_key` belongs to, for `agent_id`.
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

    /// `agent_id`'s dev settings.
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

    /// Whether any agent of the user requires the dev gate.
    pub async fn dev_any_gate(&self, user_id: &str) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let (any,): (Option<bool>,) = sqlx::query_as("SELECT policy.dev_any_gate()")
            .fetch_one(&mut *tx)
            .await?;
        tx.rollback().await?;
        any.ok_or_else(no_answer)
    }

    /// The pinned refs of the user's work items linked to pull request `number` of `repo_key`
    /// (`policy.work_item_pr_refs`, migration 0267): not done, with a pinned git commit, in the
    /// user's tenant. The key folds to lower case in the function. Empty for no such item; an
    /// error is never an empty answer.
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

    /// The user's pull-request approval setting; no row is both unset.
    pub async fn pr_approval(&self, user_id: &str) -> Result<PrApproval, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let read = Self::pr_approval_in(&mut tx, user_id).await;
        tx.rollback().await?;
        read
    }

    /// The user's pull-request approval setting read in `tx`; no row is both unset.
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

    /// Stores the user's pull-request approval setting in `tx`, replacing both choices.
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

    /// The pull-request marks of the approval linked to `request_id` (the newest, as
    /// `approval_for_request` reads it); `None` without an approval.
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

    /// Stores one block notice and removes the user's notices older than 30 days, in its own
    /// transaction.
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

    /// Every plan of the user that is not abandoned on `host`, of any agent.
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

    /// The hosts of every plan of the user that is not abandoned.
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

    /// Stores one observed push per ref update of `repo_key` and removes the user's observed pushes older than
    /// 90 days, in one transaction.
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

    /// Whether the user was seen pushing `sha` to `refs/heads/<branch>` of `repo_key`; the key
    /// folds case when `fold_case`.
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
