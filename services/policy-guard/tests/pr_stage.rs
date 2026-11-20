//! The pull-request stage through the public handler: the `pr_approval` ask that skip-all does not
//! lift, the block of an unattended pull-request step, the dev gate's rule on opening a pull
//! request, and an approval honoured only on the gate commit it was given on (DB-gated on
//! `DATABASE_URL`; the registry, the executor and the judge are fakes).
mod common;

use common::dev::{pr_arguments, BRANCH, COMMIT_A, COMMIT_B, REPO_KEY};
use common::gate::Fixture;
use guard_proto::guard::v1::{ActionOutcome, ActionRequest, GrantMode, Outcome, RefUpdate};
use policy_guard::config::GateMode;

const OPEN_TOOL: &str = "mcp_code_open";
const MERGE_TOOL: &str = "mcp_code_merge";
const PLAIN_TOOL: &str = "mcp_code_plain";
const STAGE: &str = "pr_approval";

/// A fixture in `mode` whose open and merge tools have their registry roles.
async fn fixture(mode: GateMode) -> Option<Fixture> {
    let f = Fixture::new(mode).await?;
    f.h.risk.dev_roles.set(OPEN_TOOL, "open_pr");
    f.h.risk.dev_roles.set(MERGE_TOOL, "merge_pr");
    let grants = [OPEN_TOOL, MERGE_TOOL, PLAIN_TOOL].map(|t| (t.to_string(), GrantMode::Allow));
    f.h.principals.extra_grants.lock().unwrap().extend(grants);
    Some(f)
}

fn call(f: &Fixture, tool: &str) -> ActionRequest {
    let mut req = f.seed.request();
    req.tool_ref = format!("{tool}@1:send");
    req.arguments = pr_arguments();
    req
}

fn unattended(mut req: ActionRequest) -> ActionRequest {
    req.unattended = true;
    req
}

fn assert_answer(out: &ActionOutcome, outcome: Outcome, reason: &str) {
    assert_eq!(out.outcome(), outcome, "{out:?}");
    assert_eq!(
        (out.stage.as_str(), out.reason.as_str()),
        (STAGE, reason),
        "{out:?}"
    );
}

fn assert_pr_ask(out: &ActionOutcome) {
    assert_answer(out, Outcome::Ask, "pr_approval");
    assert!(!out.approval_id.is_empty(), "{out:?}");
}

/// A plan on the call's branch whose gate passed on `commit`; returns the plan id.
async fn passed_plan(f: &Fixture, commit: &str) -> String {
    let plan = f.seed.add_plan("ready_to_ship").await;
    f.seed.set_gate(&plan, "passed", commit, false).await;
    plan
}

/// The Guard saw `commit` pushed to `refs/heads/<branch>` of the fixture's repository.
async fn pushed(f: &Fixture, branch: &str, commit: &str) {
    let update = RefUpdate {
        r#ref: format!("refs/heads/{branch}"),
        old_sha: "0".repeat(40),
        new_sha: commit.into(),
    };
    let (store, seed) = (&f.h.deps.store, &f.seed);
    let updates = [update];
    let insert = store.insert_observed_pushes(&seed.user, &seed.agent, REPO_KEY, &updates);
    insert.await.unwrap();
}

/// `cleanup_dev`, plus the user's observed pushes.
async fn cleanup(f: &Fixture) {
    let mut tx = f.seed.pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(&f.seed.user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM policy.observed_push")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    f.seed.cleanup_dev().await;
}

/// Proposes `req`, approves its ASK and returns the approval id.
async fn asked_and_approved(f: &Fixture, req: &ActionRequest) -> String {
    let out = f.propose(req.clone()).await;
    assert_pr_ask(&out);
    f.seed
        .set_approval_status(&req.request_id, "approved")
        .await;
    out.approval_id
}

#[tokio::test]
async fn opening_and_merging_ask_by_default_with_a_pr_approval_that_is_never_a_rule() {
    let Some(f) = fixture(GateMode::Off).await else {
        return;
    };
    for tool in [OPEN_TOOL, MERGE_TOOL] {
        let out = f.propose(call(&f, tool)).await;
        assert_pr_ask(&out);
        let row = f.seed.approval_pr_row(&out.approval_id).await;
        let role = if tool == OPEN_TOOL {
            "open_pr"
        } else {
            "merge_pr"
        };
        assert_eq!(
            row,
            (Some(role.into()), false, None, false, Some(STAGE.into()))
        );
    }
    assert_eq!(f.h.dispatches(), 0);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn skip_all_does_not_lift_an_open_it_asks_once_and_the_approval_dispatches() {
    let Some(f) = fixture(GateMode::Enforce).await else {
        return;
    };
    f.skip_all_on().await;
    let req = call(&f, OPEN_TOOL);
    let approval = asked_and_approved(&f, &req).await;
    let row = f.seed.approval_pr_row(&approval).await;
    assert_eq!((row.0.as_deref(), row.1), (Some("open_pr"), true));
    assert_eq!(f.h.dispatches(), 0);
    let out = f.propose(req).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(f.h.dispatches(), 1);
    f.seed.cleanup_dev().await;
}

/// The one notice a fresh unattended block of `role` writes on the fixture's repository.
fn notice(role: &str, branch: Option<&str>) -> (String, String, Option<String>, Option<String>) {
    let reason = "pr_needs_user".to_string();
    (
        role.into(),
        reason,
        Some(REPO_KEY.into()),
        branch.map(str::to_string),
    )
}

#[tokio::test]
async fn a_fresh_unattended_merge_is_blocked_for_every_setting_and_writes_one_notice_each() {
    let Some(f) = fixture(GateMode::Enforce).await else {
        return;
    };
    let mut want = Vec::new();
    // A merge has no `auto` (the column refuses it), so the third case stores `auto` for opening.
    for skip_all in [false, true] {
        if skip_all {
            f.skip_all_on().await;
        }
        for (open, merge) in [(None, None), (None, Some("ask")), (Some("auto"), None)] {
            f.seed.set_pr_approval(open, merge).await;
            let req = unattended(call(&f, MERGE_TOOL));
            let out = f.propose(req.clone()).await;
            assert_answer(&out, Outcome::Block, "pr_needs_user");
            want.push(notice("merge_pr", None));
            assert_eq!(
                f.seed.pr_notices().await,
                want,
                "{skip_all} {open:?} {merge:?}"
            );
            // The replay of the recorded block writes no second notice.
            assert_answer(&f.propose(req).await, Outcome::Block, "pr_needs_user");
            assert_eq!(f.seed.pr_notices().await.len(), want.len());
        }
    }
    assert_eq!(f.h.dispatches(), 0);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_fresh_unattended_open_with_no_setting_is_blocked_with_one_notice_and_ask_asks() {
    let Some(f) = fixture(GateMode::Off).await else {
        return;
    };
    let req = unattended(call(&f, OPEN_TOOL));
    assert_answer(
        &f.propose(req.clone()).await,
        Outcome::Block,
        "pr_needs_user",
    );
    let want = vec![notice("open_pr", Some(BRANCH))];
    assert_eq!(f.seed.pr_notices().await, want);
    assert_answer(&f.propose(req).await, Outcome::Block, "pr_needs_user");
    assert_eq!(f.seed.pr_notices().await, want);
    f.seed.set_pr_approval(Some("ask"), None).await;
    assert_pr_ask(&f.propose(unattended(call(&f, OPEN_TOOL))).await);
    assert_eq!(f.seed.pr_notices().await, want);
    assert_eq!(f.h.dispatches(), 0);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn an_approval_on_one_gate_commit_is_stale_once_the_gate_moved_and_a_new_call_asks() {
    let Some(f) = fixture(GateMode::Off).await else {
        return;
    };
    f.seed.require_gate(true).await;
    let plan = passed_plan(&f, COMMIT_A).await;
    pushed(&f, BRANCH, COMMIT_A).await;
    pushed(&f, BRANCH, COMMIT_B).await;
    let req = call(&f, OPEN_TOOL);
    let approval = asked_and_approved(&f, &req).await;
    let commit = |row: (Option<String>, bool, Option<String>, bool, Option<String>)| row.2;
    assert_eq!(
        commit(f.seed.approval_pr_row(&approval).await).as_deref(),
        Some(COMMIT_A)
    );
    f.seed.set_gate(&plan, "passed", COMMIT_B, false).await;
    assert_answer(
        &f.propose(req.clone()).await,
        Outcome::Block,
        "pr_approval_stale",
    );
    assert_answer(&f.propose(req).await, Outcome::Block, "pr_approval_stale");
    assert_eq!(f.h.dispatches(), 0);
    let again = f.propose(call(&f, OPEN_TOOL)).await;
    assert_pr_ask(&again);
    assert_ne!(again.approval_id, approval);
    let row = f.seed.approval_pr_row(&again.approval_id).await;
    assert_eq!(commit(row).as_deref(), Some(COMMIT_B));
    assert_eq!(f.seed.pr_notices().await.len(), 0);
    assert_eq!(f.h.dispatches(), 0);
    cleanup(&f).await;
}

#[tokio::test]
async fn an_approved_merge_proposed_again_unattended_is_blocked_and_the_user_is_told() {
    let Some(f) = fixture(GateMode::Off).await else {
        return;
    };
    let by_request = call(&f, MERGE_TOOL);
    asked_and_approved(&f, &by_request).await;
    let out = f.propose(unattended(by_request)).await;
    assert_answer(&out, Outcome::Block, "pr_needs_user");
    assert_eq!(f.seed.pr_notices().await.len(), 1);
    let by_task = call(&f, MERGE_TOOL);
    asked_and_approved(&f, &by_task).await;
    f.seed
        .exec(
            "UPDATE runtime.task SET unattended = true WHERE id = $1::text",
            &f.seed.task,
        )
        .await;
    assert_answer(&f.propose(by_task).await, Outcome::Block, "pr_needs_user");
    assert_eq!(f.seed.pr_notices().await.len(), 2);
    assert_eq!(f.h.dispatches(), 0);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_required_gate_blocks_an_open_with_its_reason_even_after_an_approval() {
    let Some(f) = fixture(GateMode::Off).await else {
        return;
    };
    f.seed.require_gate(true).await;
    let mut unreadable = call(&f, OPEN_TOOL);
    unreadable.arguments = br#"{"head":"fork:feature-x","owner":"team","repo":"app"}"#.to_vec();
    assert_answer(
        &f.propose(unreadable).await,
        Outcome::Block,
        "pr_args_unreadable",
    );
    let no_plan = f.propose(call(&f, OPEN_TOOL)).await;
    assert_answer(&no_plan, Outcome::Block, "gate_no_plan");
    pushed(&f, BRANCH, COMMIT_A).await;
    let cases = [
        ("failed", "ready_to_ship", "gate_not_passed"),
        ("needs_ack", "ready_to_ship", "gate_not_passed"),
        ("passed", "open", "gate_not_passed"),
        ("passed", "abandoned", "gate_no_plan"),
    ];
    for (state, status, reason) in cases {
        let plan = passed_plan(&f, COMMIT_A).await;
        let req = call(&f, OPEN_TOOL);
        asked_and_approved(&f, &req).await;
        f.seed.set_gate(&plan, state, COMMIT_A, false).await;
        f.seed.set_plan_status(&plan, status).await;
        assert_answer(&f.propose(req).await, Outcome::Block, reason);
        f.seed.set_plan_status(&plan, "abandoned").await;
    }
    assert_eq!(f.h.dispatches(), 0);
    cleanup(&f).await;
}

#[tokio::test]
async fn a_passed_gate_opens_only_after_its_commit_was_seen_pushed_to_the_plans_branch() {
    let Some(f) = fixture(GateMode::Off).await else {
        return;
    };
    f.seed.require_gate(true).await;
    passed_plan(&f, COMMIT_A).await;
    let missing = |out: &ActionOutcome| assert_answer(out, Outcome::Block, "gate_push_missing");
    missing(&f.propose(call(&f, OPEN_TOOL)).await);
    pushed(&f, BRANCH, COMMIT_B).await;
    pushed(&f, "other", COMMIT_A).await;
    missing(&f.propose(call(&f, OPEN_TOOL)).await);
    pushed(&f, BRANCH, COMMIT_A).await;
    assert_pr_ask(&f.propose(call(&f, OPEN_TOOL)).await);
    assert_eq!(f.h.dispatches(), 0);
    cleanup(&f).await;
}

#[tokio::test]
async fn without_a_required_gate_no_gate_rule_blocks() {
    let Some(f) = fixture(GateMode::Off).await else {
        return;
    };
    let mut unreadable = call(&f, OPEN_TOOL);
    unreadable.arguments = br#"{"owner":"team","repo":"app"}"#.to_vec();
    assert_pr_ask(&f.propose(unreadable).await);
    assert_pr_ask(&f.propose(call(&f, OPEN_TOOL)).await);
    let plan = f.seed.add_plan("open").await;
    f.seed.set_gate(&plan, "failed", COMMIT_A, false).await;
    assert_pr_ask(&f.propose(call(&f, OPEN_TOOL)).await);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_connector_tool_without_a_role_is_decided_as_before() {
    let Some(f) = fixture(GateMode::Off).await else {
        return;
    };
    f.seed.require_gate(true).await;
    let out = f.propose(unattended(call(&f, PLAIN_TOOL))).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(f.h.dispatches(), 1);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn an_empty_answer_of_the_dev_reads_is_an_error_never_not_required() {
    let Some(f) = fixture(GateMode::Off).await else {
        return;
    };
    let store = &f.h.deps.store;
    let agent = &f.seed.agent;
    assert!(store
        .dev_branch_gate("", agent, REPO_KEY, BRANCH, false)
        .await
        .is_err());
    assert!(store.dev_agent_gate("", agent).await.is_err());
    assert!(store.dev_any_gate("").await.is_err());
    let user = &f.seed.user;
    let gate = store
        .dev_branch_gate(user, agent, REPO_KEY, BRANCH, false)
        .await;
    assert!(!gate.unwrap().required);
    f.seed.require_gate(true).await;
    assert!(store.dev_any_gate(user).await.unwrap());
    assert!(
        store
            .dev_agent_gate(user, agent)
            .await
            .unwrap()
            .require_gate
    );
    f.seed.cleanup_dev().await;
}
