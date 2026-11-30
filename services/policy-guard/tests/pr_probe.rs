//! The Guard's own head and base probes before a pull-request call leaves, through the public
//! handler with a recording executor (DB-gated on `DATABASE_URL`; the registry, the executor and
//! the judge are fakes).
mod common;

use std::sync::Arc;

use common::dev::{
    envelope, LinkedItem, RecordingExec, BASE_PROBE, BRANCH, BRANCH_PROBE, CODE_HOST, COMMIT_A,
    COMMIT_B, OTHER_TENANT, OWNER, PULL_PROBE, REPO, REPO_KEY,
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

// ---- work items linked to the pull request (migration 0267) ----

const PR_NUMBER: i32 = 7;

/// A not done item of the fixture's user, pinned to `pinned`, linked to the call's pull request.
fn item(f: &Fixture, pinned: Option<&'static str>) -> LinkedItem {
    LinkedItem {
        user: f.seed.user.clone(),
        state: "open",
        pinned,
        pr: (REPO_KEY, PR_NUMBER),
    }
}

/// The merge `merge_call` names, approved: the merge is allowed unless a check stops it.
async fn merged(f: &Fixture) -> ActionOutcome {
    approved(f, &merge_call(f)).await
}

#[tokio::test]
async fn a_merge_whose_head_is_not_the_commit_a_linked_item_pins_is_blocked_and_never_sent() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    rec.pull(COMMIT_B, BRANCH, "main");
    let out = merged(&f).await;
    assert_block(&out, "work_item_ref_mismatch");
    assert_eq!(rec.names(), [PULL_PROBE]);
    assert!(!rec.names().iter().any(|n| n == MERGE_TOOL));
    assert_eq!(f.seed.count_rows("policy.execution_token").await, 0);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_merge_whose_head_is_the_pinned_commit_is_sent() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    rec.pull(COMMIT_A, BRANCH, "main");
    let out = merged(&f).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(rec.names(), [PULL_PROBE, MERGE_TOOL]);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_failed_or_unreadable_head_probe_blocks_a_linked_merge_and_sends_nothing() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    let not_json = Ok(br#"{"isError":false,"text":"<html>","droppedParts":0}"#.to_vec());
    for answer in [Err(ClientError::Unavailable("down".into())), not_json] {
        rec.sent.lock().unwrap().clear();
        rec.answer(PULL_PROBE, answer);
        assert_block(&merged(&f).await, "gate_probe_failed");
        assert_eq!(rec.names(), [PULL_PROBE]);
    }
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_linked_item_makes_the_probe_run_for_a_user_with_no_gated_agent() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    // No require_gate: this is the user `a_merge_for_a_user_without_a_gated_agent_sends_no_probe`
    // covers, and without a linked item that test still sees no probe.
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    rec.pull(COMMIT_B, BRANCH, "main");
    assert_block(&merged(&f).await, "work_item_ref_mismatch");
    assert_eq!(rec.names(), [PULL_PROBE]);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn an_item_that_does_not_apply_leaves_the_merge_as_it_was() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    let others = [
        // No pinned ref.
        LinkedItem {
            pinned: None,
            ..item(&f, None)
        },
        // Done.
        LinkedItem {
            state: "done",
            ..item(&f, Some(COMMIT_A))
        },
        // Another tenant's item on the same pull request.
        LinkedItem {
            user: OTHER_TENANT.into(),
            ..item(&f, Some(COMMIT_A))
        },
        // Another pull request number, and another repository.
        LinkedItem {
            pr: (REPO_KEY, PR_NUMBER + 1),
            ..item(&f, Some(COMMIT_A))
        },
        LinkedItem {
            pr: ("code.example.org/team/other", PR_NUMBER),
            ..item(&f, Some(COMMIT_A))
        },
    ];
    for other in &others {
        f.seed.add_linked_item(other).await;
    }
    rec.pull(COMMIT_B, BRANCH, "main");
    let out = merged(&f).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    // No probe: nothing applied, and no gated agent either.
    assert_eq!(rec.names(), [MERGE_TOOL]);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn every_linked_item_must_pin_the_head() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    f.seed.add_linked_item(&item(&f, Some(COMMIT_B))).await;
    for head in [COMMIT_A, COMMIT_B] {
        rec.sent.lock().unwrap().clear();
        rec.pull(head, BRANCH, "main");
        assert_block(&merged(&f).await, "work_item_ref_mismatch");
        assert_eq!(rec.names(), [PULL_PROBE], "{head}");
    }
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_merge_that_does_not_name_its_pull_request_readably_is_blocked_for_a_linked_user_only() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    for number in [
        json!(0),
        json!("7"),
        json!(7.5),
        json!(2_147_483_648_i64),
        json!(null),
    ] {
        let mut req = merge_call(&f);
        req.arguments = json!({"number": number, "owner": OWNER, "repo": REPO})
            .to_string()
            .into_bytes();
        rec.sent.lock().unwrap().clear();
        assert_block(&approved(&f, &req).await, "pr_args_unreadable");
        assert!(rec.names().is_empty(), "{number}");
    }
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_merge_that_does_not_name_its_repository_readably_is_blocked_for_a_linked_user_only() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    // The number is fine; the owner or the repository is missing, not a string, or not a name.
    for args in [
        json!({"number": 7, "repo": REPO}),
        json!({"number": 7, "owner": OWNER}),
        json!({"number": 7, "owner": null, "repo": REPO}),
        json!({"number": 7, "owner": OWNER, "repo": 5}),
        json!({"number": 7, "owner": "", "repo": REPO}),
        json!({"number": 7, "owner": OWNER, "repo": ""}),
        json!({"number": 7, "owner": "a b", "repo": REPO}),
    ] {
        let mut req = merge_call(&f);
        req.arguments = args.to_string().into_bytes();
        rec.sent.lock().unwrap().clear();
        assert_block(&approved(&f, &req).await, "pr_args_unreadable");
        assert!(rec.names().is_empty(), "{args}");
    }
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_gated_merge_with_a_matching_linked_item_is_decided_by_the_gate_as_before() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    gated_plan(&f).await;
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    rec.commit(BASE_PROBE, BASE_1);
    // The item and the gate agree: sent, with the one head probe at dispatch (and one at the ask).
    rec.pull(COMMIT_A, BRANCH, "main");
    let req = merge_call(&f);
    assert_ask(&f.propose(req.clone()).await);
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

// ---- the verified head is sent as the merge's expected head ----

const HEAD_ARG: &str = "expectedHeadSha";

/// A merge by the gated user, approved at `COMMIT_A`, on a catalogue that names `HEAD_ARG`.
async fn gated_merge(f: &Fixture, rec: &RecordingExec, req: &ActionRequest) -> ActionOutcome {
    gated_plan(f).await;
    rec.pull(COMMIT_A, BRANCH, "main");
    rec.commit(BASE_PROBE, BASE_1);
    approved(f, req).await
}

/// The last request the executor got, which is the merge.
fn merge_sent(rec: &RecordingExec) -> guard_proto::guard::v1::ExecuteRequest {
    let sent = rec.sent.lock().unwrap().clone();
    let last = sent.last().unwrap().clone();
    assert_eq!(envelope(&last)["params"]["name"], MERGE_TOOL);
    last
}

fn claims_of(token: &str) -> exec_token::Claims {
    let key = exec_token::SigningKey::from_secret_bytes("test", &[5u8; 32]).unwrap();
    let mut keys = exec_token::KeySet::new();
    assert!(keys.insert("test", &key.public_key_bytes(), 0, 4_000_000_000));
    exec_token::verify(token, &keys, policy_guard::token::unix_now()).unwrap()
}

fn sent_arguments(sent: &guard_proto::guard::v1::ExecuteRequest) -> serde_json::Value {
    envelope(sent)["params"]["arguments"].clone()
}

#[tokio::test]
async fn a_gated_merge_sends_the_probed_head_as_the_expected_head_under_the_bodys_own_hash() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.h.risk.dev_roles.set_head_sha_arg(Some(HEAD_ARG));
    let req = merge_call(&f);
    let out = gated_merge(&f, &rec, &req).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    let sent = merge_sent(&rec);
    assert_eq!(
        sent_arguments(&sent),
        json!({"expectedHeadSha": COMMIT_A, "number": 7, "owner": OWNER, "repo": REPO})
    );
    // The token binds the body that was sent; the action hash is the agent's call as proposed.
    let claims = claims_of(&sent.execution_token);
    assert_eq!(
        claims.bh.as_deref(),
        Some(exec_token::body_hash(&sent.request_body).as_str())
    );
    assert_eq!(sent.arguments, req.arguments);
    // The note of the outcome says which head was sent; the agent's arguments are not rewritten.
    let notes = f.seed.task_events("tool.outcome").await;
    let note = notes.last().unwrap();
    assert_eq!(note["expectedHeadSha"], COMMIT_A);
    assert_eq!(
        note["callShape"]["names"],
        json!(["number", "owner", "repo"])
    );
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn the_expected_head_leaves_the_action_hash_and_the_agents_arguments_as_they_were() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    rec.pull(COMMIT_A, BRANCH, "main");
    let mut seen = Vec::new();
    for arg in [None, Some(HEAD_ARG)] {
        f.h.risk.dev_roles.set_head_sha_arg(arg);
        let out = merged(&f).await;
        assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
        seen.push(merge_sent(&rec));
    }
    let (plain, pinned) = (&seen[0], &seen[1]);
    assert_eq!(
        sent_arguments(plain),
        json!({"number": 7, "owner": OWNER, "repo": REPO})
    );
    assert_eq!(
        sent_arguments(pinned),
        json!({"expectedHeadSha": COMMIT_A, "number": 7, "owner": OWNER, "repo": REPO})
    );
    let (a, b) = (
        claims_of(&plain.execution_token),
        claims_of(&pinned.execution_token),
    );
    assert_eq!(a.ah, b.ah);
    assert_ne!(a.bh, b.bh);
    assert_eq!(plain.arguments, pinned.arguments);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_merge_linked_to_a_pinned_item_sends_the_probed_head_for_a_user_with_no_gate() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.h.risk.dev_roles.set_head_sha_arg(Some(HEAD_ARG));
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    rec.pull(COMMIT_A, BRANCH, "main");
    let out = merged(&f).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(rec.names(), [PULL_PROBE, MERGE_TOOL]);
    assert_eq!(sent_arguments(&merge_sent(&rec))[HEAD_ARG], json!(COMMIT_A));
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_merge_with_no_gate_and_no_pinned_item_is_sent_exactly_as_proposed() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.h.risk.dev_roles.set_head_sha_arg(Some(HEAD_ARG));
    // A linked item with no pinned ref does not make the Guard verify anything either.
    f.seed.add_linked_item(&item(&f, None)).await;
    let req = merge_call(&f);
    let out = approved(&f, &req).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(rec.names(), [MERGE_TOOL]);
    let sent = merge_sent(&rec);
    assert_eq!(
        sent_arguments(&sent),
        json!({"number": 7, "owner": OWNER, "repo": REPO})
    );
    let notes = f.seed.task_events("tool.outcome").await;
    assert!(notes.last().unwrap().get("expectedHeadSha").is_none());
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn an_expected_head_the_agent_sent_equal_to_the_probed_head_is_left_alone() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.h.risk.dev_roles.set_head_sha_arg(Some(HEAD_ARG));
    let mut req = merge_call(&f);
    req.arguments = json!({"expectedHeadSha": COMMIT_A, "number": 7, "owner": OWNER, "repo": REPO})
        .to_string()
        .into_bytes();
    let out = gated_merge(&f, &rec, &req).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    let sent = merge_sent(&rec);
    assert_eq!(
        sent_arguments(&sent),
        json!({"expectedHeadSha": COMMIT_A, "number": 7, "owner": OWNER, "repo": REPO})
    );
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn another_expected_head_than_the_probed_one_is_blocked_and_nothing_is_sent() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.h.risk.dev_roles.set_head_sha_arg(Some(HEAD_ARG));
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    rec.pull(COMMIT_A, BRANCH, "main");
    for sent_head in [json!(COMMIT_B), json!(""), json!(7), json!(null)] {
        let mut req = merge_call(&f);
        req.arguments =
            json!({"expectedHeadSha": sent_head, "number": 7, "owner": OWNER, "repo": REPO})
                .to_string()
                .into_bytes();
        rec.sent.lock().unwrap().clear();
        assert_block(&approved(&f, &req).await, "pr_expected_head_mismatch");
        assert_eq!(rec.names(), [PULL_PROBE], "{sent_head}");
    }
    assert_eq!(f.seed.count_rows("policy.execution_token").await, 0);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_catalogue_without_the_head_entry_injects_nothing_and_blocks_nothing() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    rec.pull(COMMIT_A, BRANCH, "main");
    let out = merged(&f).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(
        sent_arguments(&merge_sent(&rec)),
        json!({"number": 7, "owner": OWNER, "repo": REPO})
    );
    let notes = f.seed.task_events("tool.outcome").await;
    assert!(notes.last().unwrap().get("expectedHeadSha").is_none());
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn an_uppercase_full_expected_head_equals_the_probed_head_and_the_lowercase_one_is_sent() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.h.risk.dev_roles.set_head_sha_arg(Some(HEAD_ARG));
    let mut req = merge_call(&f);
    let upper = COMMIT_A.to_uppercase();
    req.arguments = json!({"expectedHeadSha": upper, "number": 7, "owner": OWNER, "repo": REPO})
        .to_string()
        .into_bytes();
    let out = gated_merge(&f, &rec, &req).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(
        sent_arguments(&merge_sent(&rec)),
        json!({"expectedHeadSha": COMMIT_A, "number": 7, "owner": OWNER, "repo": REPO})
    );
    // The call as proposed keeps the agent's spelling.
    assert_eq!(merge_sent(&rec).arguments, req.arguments);
    let notes = f.seed.task_events("tool.outcome").await;
    assert_eq!(notes.last().unwrap()["expectedHeadSha"], COMMIT_A);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_user_with_no_gate_whose_linked_item_pins_a_head_is_blocked_on_another_expected_head() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.h.risk.dev_roles.set_head_sha_arg(Some(HEAD_ARG));
    f.seed.add_linked_item(&item(&f, Some(COMMIT_A))).await;
    rec.pull(COMMIT_A, BRANCH, "main");
    // Another commit, and a prefix of the right one: neither is the probed head.
    let short = COMMIT_A[..7].to_string();
    for sent_head in [
        COMMIT_B.to_string(),
        short,
        COMMIT_A.to_uppercase()[..39].into(),
    ] {
        let mut req = merge_call(&f);
        req.arguments =
            json!({"expectedHeadSha": sent_head, "number": 7, "owner": OWNER, "repo": REPO})
                .to_string()
                .into_bytes();
        rec.sent.lock().unwrap().clear();
        assert_block(&approved(&f, &req).await, "pr_expected_head_mismatch");
        assert_eq!(rec.names(), [PULL_PROBE], "{sent_head}");
    }
    assert_eq!(f.seed.count_rows("policy.execution_token").await, 0);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_case_variant_of_the_head_key_is_passed_through_and_the_right_key_is_still_injected() {
    let Some((f, rec)) = fixture().await else {
        return;
    };
    f.h.risk.dev_roles.set_head_sha_arg(Some(HEAD_ARG));
    let mut req = merge_call(&f);
    req.arguments = json!({"ExpectedHeadSha": COMMIT_B, "number": 7, "owner": OWNER, "repo": REPO})
        .to_string()
        .into_bytes();
    let out = gated_merge(&f, &rec, &req).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(
        sent_arguments(&merge_sent(&rec)),
        json!({
            "ExpectedHeadSha": COMMIT_B,
            "expectedHeadSha": COMMIT_A,
            "number": 7,
            "owner": OWNER,
            "repo": REPO
        })
    );
    f.seed.cleanup_dev().await;
}
