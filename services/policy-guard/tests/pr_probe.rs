//! The Guard's own head and base probes before a pull-request call leaves, through the public
//! handler with a recording executor (DB-gated on `DATABASE_URL`; the registry, the executor and
//! the judge are fakes).
mod common;

use std::sync::Arc;

use common::dev::{
    envelope, RecordingExec, BASE_PROBE, BRANCH, BRANCH_PROBE, CODE_HOST, COMMIT_A, COMMIT_B,
    OWNER, PULL_PROBE, REPO, REPO_KEY,
};
use common::gate::Fixture;
use guard_proto::guard::v1::{ActionOutcome, ActionRequest, GrantMode, Outcome, RefUpdate};
use policy_guard::clients::ClientError;
use policy_guard::config::GateMode;
use serde_json::json;

const OPEN_TOOL: &str = "mcp_code_open";
const MERGE_TOOL: &str = "mcp_code_merge";
const BASE_1: &str = "cccccccccccccccccccccccccccccccccccccccc";
const BASE_2: &str = "dddddddddddddddddddddddddddddddddddddddd";

/// A fixture whose dev tools have their roles and whose executor records every request.
async fn fixture() -> Option<(Fixture, Arc<RecordingExec>)> {
    let mut f = Fixture::new(GateMode::Off).await?;
    f.h.risk.dev_roles.set(OPEN_TOOL, "open_pr");
    f.h.risk.dev_roles.set(MERGE_TOOL, "merge_pr");
    let grants = [OPEN_TOOL, MERGE_TOOL].map(|t| (t.to_string(), GrantMode::Allow));
    f.h.principals.extra_grants.lock().unwrap().extend(grants);
    let rec = Arc::new(RecordingExec::default());
    f.h.deps.executor = rec.clone();
    Some((f, rec))
}

fn open_call(f: &Fixture, owner: &str, base: &str) -> ActionRequest {
    let mut req = f.seed.request();
    req.tool_ref = format!("{OPEN_TOOL}@1:send");
    let args = json!({"base": base, "head": BRANCH, "owner": owner, "repo": REPO});
    req.arguments = args.to_string().into_bytes();
    req
}

fn merge_call(f: &Fixture) -> ActionRequest {
    let mut req = f.seed.request();
    req.tool_ref = format!("{MERGE_TOOL}@1:send");
    req.arguments = json!({"number": 7, "owner": OWNER, "repo": REPO})
        .to_string()
        .into_bytes();
    req
}

fn assert_block(out: &ActionOutcome, reason: &str) {
    assert_eq!(out.outcome(), Outcome::Block, "{out:?}");
    assert_eq!(
        (out.stage.as_str(), out.reason.as_str()),
        ("hard_rules", reason)
    );
}

fn assert_ask(out: &ActionOutcome) {
    assert_eq!(out.outcome(), Outcome::Ask, "{out:?}");
    assert_eq!(
        (out.stage.as_str(), out.reason.as_str()),
        ("pr_approval", "pr_approval")
    );
}

/// The fixture agent requires the gate; a plan on the branch passed on `COMMIT_A` against
/// `BASE_1`, and `COMMIT_A` was seen pushed to the branch. Returns the plan id.
async fn gated_plan(f: &Fixture) -> String {
    f.seed.require_gate(true).await;
    pushed(f, COMMIT_A).await;
    passed_plan(f).await
}

/// The Guard saw `commit` pushed to the plan's branch.
async fn pushed(f: &Fixture, commit: &str) {
    let update = RefUpdate {
        r#ref: format!("refs/heads/{BRANCH}"),
        old_sha: "0".repeat(40),
        new_sha: commit.into(),
    };
    let (store, seed) = (&f.h.deps.store, &f.seed);
    let updates = [update];
    let insert = store.insert_observed_pushes(&seed.user, &seed.agent, REPO_KEY, &updates);
    insert.await.unwrap();
}

async fn passed_plan(f: &Fixture) -> String {
    let plan = f.seed.add_plan("ready_to_ship").await;
    f.seed.set_gate(&plan, "passed", COMMIT_A, false).await;
    f.seed.set_gate_base(&plan, BASE_1).await;
    plan
}

/// Proposes `req`, approves its ASK and proposes it again.
async fn approved(f: &Fixture, req: &ActionRequest) -> ActionOutcome {
    assert_ask(&f.propose(req.clone()).await);
    f.seed
        .set_approval_status(&req.request_id, "approved")
        .await;
    f.propose(req.clone()).await
}

async fn approval_status(f: &Fixture, req: &ActionRequest) -> String {
    let mut tx = f.seed.tx().await;
    let (status,): (String,) =
        sqlx::query_as("SELECT status FROM policy.approval WHERE request_id = $1::text")
            .bind(&req.request_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    status
}

#[tokio::test]
async fn a_required_gate_with_the_heads_and_base_of_the_gate_sends_probes_then_the_call() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    gated_plan(&f).await;
    rec.commit(BRANCH_PROBE, COMMIT_A);
    rec.commit(BASE_PROBE, BASE_1);
    let out = approved(&f, &open_call(&f, OWNER, "main")).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(rec.names(), [BRANCH_PROBE, BASE_PROBE, OPEN_TOOL]);
    assert_eq!(f.seed.count_rows("policy.execution_token").await, 1);
    let sent = rec.sent.lock().unwrap().clone();
    assert_eq!(sent[0].destination, sent[2].destination);
    assert_eq!(sent[0].credential_handle, sent[2].credential_handle);
    assert_ne!(sent[0].request_id, sent[2].request_id);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_required_gate_blocks_another_head_a_failed_probe_and_an_unreadable_answer() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    gated_plan(&f).await;
    let not_json = Ok(br#"{"isError":false,"text":"<html>","droppedParts":0}"#.to_vec());
    let cases = [
        (
            Ok(common::dev::runner_answer(
                &json!({"commit": {"sha": COMMIT_B}}),
            )),
            "gate_head_mismatch",
        ),
        (
            Err(ClientError::Unavailable("down".into())),
            "gate_probe_failed",
        ),
        (not_json, "gate_probe_failed"),
    ];
    for (answer, reason) in cases {
        rec.sent.lock().unwrap().clear();
        rec.answer(BRANCH_PROBE, answer);
        let req = open_call(&f, OWNER, "main");
        assert_block(&approved(&f, &req).await, reason);
        assert_eq!(rec.names(), [BRANCH_PROBE]);
        assert_eq!(approval_status(&f, &req).await, "approved");
        assert_block(&f.propose(req).await, reason);
        assert_eq!(rec.names(), [BRANCH_PROBE]);
    }
    assert_eq!(f.seed.count_rows("policy.execution_token").await, 0);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_moved_base_or_another_base_branch_blocks_the_call() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    gated_plan(&f).await;
    rec.commit(BRANCH_PROBE, COMMIT_A);
    rec.commit(BASE_PROBE, BASE_2);
    let out = approved(&f, &open_call(&f, OWNER, "main")).await;
    assert_block(&out, "gate_base_stale");
    assert_eq!(rec.names(), [BRANCH_PROBE, BASE_PROBE]);
    let sent = rec.sent.lock().unwrap().clone();
    assert_eq!(envelope(&sent[1])["params"]["arguments"]["branch"], "main");
    // The code host gets the base as written: only the plan's exact base counts as the plan's.
    for base in ["develop", "origin/main", "refs/heads/main"] {
        rec.sent.lock().unwrap().clear();
        let out = approved(&f, &open_call(&f, OWNER, base)).await;
        assert_block(&out, "gate_base_mismatch");
        assert_eq!(rec.names(), [BRANCH_PROBE], "{base}");
    }
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn without_a_required_gate_or_auto_the_call_alone_is_sent() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    passed_plan(&f).await;
    let out = approved(&f, &open_call(&f, OWNER, "main")).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(rec.names(), [OPEN_TOOL]);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn auto_sends_the_call_after_the_gates_head_with_no_approval() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.set_pr_approval(Some("auto"), None).await;
    passed_plan(&f).await;
    rec.commit(BRANCH_PROBE, COMMIT_A);
    let out = f.propose(open_call(&f, OWNER, "main")).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(rec.names(), [BRANCH_PROBE, OPEN_TOOL]);
    assert_eq!(f.seed.count_rows("policy.approval").await, 0);
    f.seed.cleanup_dev().await;
}

/// A call that ran taints its task, so the asks are proposed on a task that ran nothing.
#[tokio::test]
async fn auto_asks_on_another_head_or_a_failed_probe_and_sends_nothing() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.set_pr_approval(Some("auto"), None).await;
    passed_plan(&f).await;
    for answer in [
        Ok(common::dev::runner_answer(
            &json!({"commit": {"sha": COMMIT_B}}),
        )),
        Err(ClientError::Unavailable("down".into())),
    ] {
        rec.sent.lock().unwrap().clear();
        rec.answer(BRANCH_PROBE, answer);
        let req = open_call(&f, OWNER, "main");
        let out = f.propose(req.clone()).await;
        assert_ask(&out);
        assert_eq!(rec.names(), [BRANCH_PROBE]);
        let row = f.seed.approval_pr_row(&out.approval_id).await;
        assert_eq!(
            (row.0.as_deref(), row.2.as_deref()),
            (Some("open_pr"), Some(COMMIT_A))
        );
        assert_ask(&f.propose(req).await);
        assert_eq!(rec.names(), [BRANCH_PROBE]);
    }
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn auto_with_a_required_gate_and_another_head_is_blocked() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.set_pr_approval(Some("auto"), None).await;
    gated_plan(&f).await;
    rec.commit(BRANCH_PROBE, COMMIT_B);
    assert_block(
        &f.propose(open_call(&f, OWNER, "main")).await,
        "gate_head_mismatch",
    );
    assert_eq!(rec.names(), [BRANCH_PROBE]);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn the_probe_arguments_are_the_calls_own_json_values() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    let owner = "te\"am\",\"repo\":\"other";
    f.seed.set_pr_approval(Some("auto"), None).await;
    let key = format!("{CODE_HOST}/{owner}/{REPO}");
    let plan = f.seed.add_plan_at("ready_to_ship", &key).await;
    f.seed.set_gate(&plan, "passed", COMMIT_A, false).await;
    rec.commit(BRANCH_PROBE, COMMIT_A);
    let out = f.propose(open_call(&f, owner, "main")).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    let sent = rec.sent.lock().unwrap().clone();
    let args = &envelope(&sent[0])["params"]["arguments"];
    assert_eq!(
        *args,
        json!({"branch": BRANCH, "owner": owner, "repo": REPO})
    );
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_merge_for_a_user_without_a_gated_agent_sends_no_probe() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    passed_plan(&f).await;
    let out = approved(&f, &merge_call(&f)).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(rec.names(), [MERGE_TOOL]);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_merge_of_a_gated_branch_on_the_gates_heads_is_sent() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    gated_plan(&f).await;
    rec.pull(COMMIT_A, BRANCH, "main");
    rec.commit(BASE_PROBE, BASE_1);
    let req = merge_call(&f);
    let asked = f.propose(req.clone()).await;
    assert_eq!(
        f.seed
            .approval_pr_row(&asked.approval_id)
            .await
            .2
            .as_deref(),
        Some(COMMIT_A)
    );
    f.seed
        .set_approval_status(&req.request_id, "approved")
        .await;
    let out = f.propose(req).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(
        rec.names(),
        [PULL_PROBE, PULL_PROBE, BASE_PROBE, MERGE_TOOL]
    );
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_merge_of_a_gated_head_never_seen_pushed_is_blocked_until_it_was() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.require_gate(true).await;
    passed_plan(&f).await;
    rec.pull(COMMIT_A, BRANCH, "main");
    rec.commit(BASE_PROBE, BASE_1);
    let out = approved(&f, &merge_call(&f)).await;
    assert_block(&out, "gate_push_missing");
    assert_eq!(rec.names(), [PULL_PROBE, PULL_PROBE]);
    pushed(&f, COMMIT_A).await;
    let out = approved(&f, &merge_call(&f)).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_merge_is_blocked_on_a_newer_head_another_base_or_a_head_other_than_approved() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    gated_plan(&f).await;
    rec.commit(BASE_PROBE, BASE_1);
    let cases = [
        ((COMMIT_B, "main"), (COMMIT_B, "main"), "gate_head_mismatch"),
        (
            (COMMIT_A, "develop"),
            (COMMIT_A, "develop"),
            "gate_base_mismatch",
        ),
        ((COMMIT_A, "main"), (COMMIT_B, "main"), "pr_approval_stale"),
    ];
    for (at_ask, at_dispatch, reason) in cases {
        rec.sent.lock().unwrap().clear();
        rec.pull(at_ask.0, BRANCH, at_ask.1);
        let req = merge_call(&f);
        assert_ask(&f.propose(req.clone()).await);
        f.seed
            .set_approval_status(&req.request_id, "approved")
            .await;
        rec.pull(at_dispatch.0, BRANCH, at_dispatch.1);
        assert_block(&f.propose(req).await, reason);
        assert_eq!(rec.names(), [PULL_PROBE, PULL_PROBE], "{reason}");
    }
    f.seed.cleanup_dev().await;
}
