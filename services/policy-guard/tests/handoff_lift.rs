//! The taint ASK on agent hand-offs by gate mode, through the public handlers (DB-gated on
//! `DATABASE_URL`): enforce lifts it on messages, delegations and room posts. Rooms are in `room_chain.rs`,
//! the pure stage order in `eval/tests/messages.rs` and `eval/delegate_tests.rs`.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;
use std::sync::Arc;

use common::gate::{Fixture, CONNECTOR_HOST, EXPIRED_TTL_SECS, TTL_SECS};
use common::room::{delegation, tainted_message, DelegatingPrincipals};
use guard_proto::guard::v1::{ActionOutcome, ActionRequest, GrantMode, JudgeVerdict, Outcome};
use policy_guard::config::GateMode;
use policy_guard::eval::{REASON_AGENT_SKIP_ALL_TAINT_LIFTED, REASON_HANDOFF_LIFTED};

const REASON_TAINTED: &str = "tainted_input";
const REASON_LIFTED_HOST: &str = "taint_lifted_approved_host";

/// `mode` with an agent that may delegate to a sibling; returns the sibling's id.
async fn with_recipient(mode: GateMode) -> Option<(Fixture, String)> {
    let mut f = Fixture::new(mode).await?;
    let recipient = f.seed.sibling().await.agent;
    f.h.deps.principals = Arc::new(DelegatingPrincipals {
        targets: vec![recipient.clone()],
    });
    Some((f, recipient))
}

fn assert_taint_ask(out: &ActionOutcome, what: &str) {
    assert_eq!(out.outcome(), Outcome::Ask, "{what}: {out:?}");
    assert_eq!(
        (out.stage.as_str(), out.reason.as_str()),
        ("taint", REASON_TAINTED),
        "{what}"
    );
    assert_ne!(out.approval_id, "", "{what}");
}

fn tainted(mut req: ActionRequest) -> ActionRequest {
    req.taint = vec!["web".into()];
    req
}

/// A tainted worker action on an internal destination.
fn internal(f: &Fixture, tool_ref: &str, destination: &str) -> ActionRequest {
    let mut req = tainted(f.seed.request());
    req.tool_ref = tool_ref.into();
    req.destination = destination.into();
    req.arguments = br#"{"path":"a.txt"}"#.to_vec();
    req.credential_handle = String::new();
    req
}

#[tokio::test]
async fn enforce_passes_a_tainted_hand_off_in_a_direct_chat_with_no_card() {
    let Some((f, to)) = with_recipient(GateMode::Enforce).await else {
        return;
    };
    for req in [
        tainted_message(&f.seed, &to),
        delegation(&f.seed, &to, true),
    ] {
        let out = f.propose(req).await;
        assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
        assert_eq!(out.reason, REASON_HANDOFF_LIFTED);
        assert_eq!(out.approval_id, "");
    }
    assert_eq!(f.seed.count_rows("policy.approval").await, 0);
    assert_eq!(f.h.dispatches(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn off_and_shadow_still_ask_on_a_tainted_hand_off() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let Some((f, to)) = with_recipient(mode).await else {
            return;
        };
        let message = f.propose(tainted_message(&f.seed, &to)).await;
        assert_taint_ask(&message, "message");
        let delegated = f.propose(delegation(&f.seed, &to, true)).await;
        assert_taint_ask(&delegated, "delegation");
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn enforce_keeps_a_user_ask_rule_and_the_delegation_limit_on_a_tainted_hand_off() {
    let Some((f, to)) = with_recipient(GateMode::Enforce).await else {
        return;
    };
    let outsider = f.seed.sibling().await.agent;
    let refused = f.propose(delegation(&f.seed, &outsider, true)).await;
    assert_eq!(refused.outcome(), Outcome::Block);
    assert_eq!(refused.reason, "delegate_target_not_allowed");
    f.seed.add_rule("ask", false).await;
    for req in [
        tainted_message(&f.seed, &to),
        delegation(&f.seed, &to, true),
    ] {
        let out = f.propose(req).await;
        assert_eq!(out.outcome(), Outcome::Ask, "{out:?}");
        assert_eq!(out.stage, "user_rules");
    }
    f.seed.cleanup().await;
}

#[tokio::test]
async fn enforce_passes_a_tainted_room_post_with_no_card_and_a_user_ask_rule_still_asks() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("rooms".to_string(), GrantMode::Allow));
    let out = f
        .propose(internal(&f, "rooms@1:post", "internal:rooms"))
        .await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert_eq!(out.reason, REASON_HANDOFF_LIFTED);
    assert_eq!(out.approval_id, "");
    assert_eq!(f.seed.count_rows("policy.approval").await, 0);
    f.seed.add_rule("ask", false).await;
    let asked = f
        .propose(internal(&f, "rooms@1:post", "internal:rooms"))
        .await;
    assert_eq!(asked.outcome(), Outcome::Ask, "{asked:?}");
    assert_eq!(asked.stage, "user_rules");
    f.seed.cleanup().await;
}

/// A tainted connector write on an allowlisted host: lifted only in enforce.
fn assert_connector_write(mode: GateMode, write: &ActionOutcome) {
    if mode == GateMode::Enforce {
        assert_eq!(write.reason, REASON_LIFTED_HOST, "{write:?}");
    } else {
        assert_taint_ask(write, "connector write on an allowlisted host");
    }
}

#[tokio::test]
async fn every_other_taint_ask_stays_in_every_mode() {
    for mode in [GateMode::Off, GateMode::Shadow, GateMode::Enforce] {
        let Some(f) = Fixture::new(mode).await else {
            return;
        };
        f.h.principals.extra_grants.lock().unwrap().extend([
            ("routines".to_string(), GrantMode::Allow),
            ("rooms".to_string(), GrantMode::Allow),
            ("files".to_string(), GrantMode::Allow),
        ]);
        f.allowlist(CONNECTOR_HOST).await;
        for (tool, dest) in [
            ("routines@1:create", "internal:routines"),
            ("routines@1:update", "internal:routines"),
        ] {
            let what = format!("{tool} in {mode:?}");
            assert_taint_ask(&f.propose(internal(&f, tool, dest)).await, &what);
        }
        let post = f
            .propose(internal(&f, "rooms@1:post", "internal:rooms"))
            .await;
        if mode == GateMode::Enforce {
            assert_eq!(post.outcome(), Outcome::Allow, "rooms@1:post: {post:?}");
        } else {
            assert_taint_ask(&post, &format!("rooms@1:post in {mode:?}"));
        }
        let write = f.propose(tainted(f.seed.request())).await;
        assert_connector_write(mode, &write);
        f.h.risk.irreversible.store(true, Ordering::SeqCst);
        let delete = internal(&f, "files@1:delete", "internal:files");
        assert_taint_ask(&f.propose(delete).await, "files delete");
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn taint_leaves_the_judge_input_only_in_enforce() {
    let Some(mut f) = Fixture::new(GateMode::Off).await else {
        return;
    };
    f.read_tools();
    f.allowlist(common::gate::FETCH_HOST).await;
    let mut seen = Vec::new();
    for mode in [GateMode::Off, GateMode::Shadow, GateMode::Enforce] {
        f.h.deps.gate_mode = mode;
        let out = f.propose(tainted(f.fetch())).await;
        assert_eq!(out.outcome(), Outcome::Allow, "{mode:?}: {out:?}");
        seen.push(f.h.judge.last.lock().unwrap().clone().unwrap());
    }
    assert_eq!(seen[0].taint, ["web"]);
    assert_eq!(
        seen[1], seen[0],
        "shadow's judge input is off's, field for field"
    );
    assert_eq!(seen[2].taint, Vec::<String>::new());
    seen[2].taint = seen[0].taint.clone();
    assert_eq!(seen[2], seen[0], "enforce changes nothing else");
    f.seed.cleanup().await;
}

fn assert_host_lifted(out: &ActionOutcome, what: &str) {
    assert_eq!(out.outcome(), Outcome::Allow, "{what}: {out:?}");
    assert_eq!(
        (out.stage.as_str(), out.reason.as_str()),
        ("taint", REASON_LIFTED_HOST),
        "{what}"
    );
    assert_eq!(out.approval_id, "", "{what}");
}

#[tokio::test]
async fn enforce_passes_a_tainted_write_to_a_granted_host_with_no_card_and_an_audited_reason() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.grant(&f.seed.agent, &f.run, CONNECTOR_HOST, TTL_SECS)
        .await;
    let granted = f.propose(tainted(f.seed.request())).await;
    assert_host_lifted(&granted, "granted");
    let row = f.decision_row(&granted.decision_id).await;
    let want = (
        "allow".to_string(),
        "taint".into(),
        REASON_LIFTED_HOST.into(),
    );
    assert_eq!(row, want);
    let event = f.decision_event_reason(&granted.decision_id).await;
    assert_eq!(event, REASON_LIFTED_HOST);
    assert_eq!(f.h.dispatches(), 1);
    assert_eq!(f.seed.count_rows("policy.approval").await, 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn enforce_passes_a_tainted_write_to_an_allowlisted_host_with_or_without_a_rule_allow() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.allowlist(CONNECTOR_HOST).await;
    let write = || tainted(f.seed.request());
    assert_host_lifted(&f.propose(write()).await, "allowlisted");
    f.seed.add_rule("allow", false).await;
    let ruled = f.propose(write()).await;
    assert_host_lifted(&ruled, "rule allow on an allowlisted host");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn enforce_keeps_the_ask_for_an_expired_foreign_or_missing_grant() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let write = || tainted(f.seed.request());
    f.seed.add_rule("allow", false).await;
    assert_taint_ask(&f.propose(write()).await, "rule allow with no grant");
    f.grant(&f.seed.agent, &f.run, CONNECTOR_HOST, EXPIRED_TTL_SECS)
        .await;
    assert_taint_ask(&f.propose(write()).await, "expired grant");
    f.grant(&f.seed.agent, &common::new_id(), CONNECTOR_HOST, TTL_SECS)
        .await;
    assert_taint_ask(&f.propose(write()).await, "another run's grant");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_host_passed_only_by_the_override_or_the_user_skip_all_keeps_its_taint_ask() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let write = || tainted(f.seed.request());
    f.override_on().await;
    assert_taint_ask(&f.propose(write()).await, "override");
    f.skip_all_on().await;
    assert_taint_ask(&f.propose(write()).await, "skip-all");
    f.agent_skip_all_on().await;
    let lifted = f.propose(write()).await;
    assert_eq!(lifted.outcome(), Outcome::Allow, "{lifted:?}");
    assert_eq!(lifted.reason, REASON_AGENT_SKIP_ALL_TAINT_LIFTED);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn off_and_shadow_keep_the_ask_on_a_granted_host() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let Some(f) = Fixture::new(mode).await else {
            return;
        };
        f.grant(&f.seed.agent, &f.run, CONNECTOR_HOST, TTL_SECS)
            .await;
        let out = f.propose(tainted(f.seed.request())).await;
        assert_taint_ask(&out, "granted outside enforce");
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn higher_risks_keep_their_ask_on_an_allowlisted_host() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.allowlist(CONNECTOR_HOST).await;
    let write = || tainted(f.seed.request());
    f.h.risk.irreversible.store(true, Ordering::SeqCst);
    assert_taint_ask(&f.propose(write()).await, "irreversible");
    f.h.risk.irreversible.store(false, Ordering::SeqCst);
    f.h.risk.spend.store(true, Ordering::SeqCst);
    let spend = f.propose(write()).await;
    assert_eq!(spend.outcome(), Outcome::Ask, "{spend:?}");
    assert_eq!(spend.reason, "spend_requires_approval");
    f.seed.cleanup().await;
}

async fn allowlisted() -> Option<Fixture> {
    let f = Fixture::new(GateMode::Enforce).await?;
    f.allowlist(CONNECTOR_HOST).await;
    Some(f)
}

#[tokio::test]
async fn a_grant_level_approve_a_judge_ask_and_a_rule_ask_still_win_on_an_allowlisted_host() {
    let Some(f) = allowlisted().await else {
        return;
    };
    let write = || tainted(f.seed.request());
    *f.h.principals.grant_mode.lock().unwrap() = GrantMode::Approve;
    let approve = f.propose(write()).await;
    assert_eq!(approve.reason, "grant_requires_approval", "{approve:?}");
    *f.h.principals.grant_mode.lock().unwrap() = GrantMode::Allow;
    *f.h.judge.verdict.lock().unwrap() = Some(JudgeVerdict::Ask);
    let judged = f.propose(write()).await;
    assert_eq!(judged.reason, "judge_ask", "{judged:?}");
    *f.h.judge.verdict.lock().unwrap() = None;
    f.seed.add_rule("ask", false).await;
    let ruled = f.propose(write()).await;
    assert_eq!(ruled.reason, "rule_ask", "{ruled:?}");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_always_ask_rule_and_a_deny_rule_still_win_on_an_allowlisted_host() {
    let Some(f) = allowlisted().await else {
        return;
    };
    f.seed.add_rule("ask", true).await;
    let always = f.propose(tainted(f.seed.request())).await;
    assert_eq!(always.reason, "always_ask_rule", "{always:?}");
    let Some(g) = allowlisted().await else {
        return;
    };
    g.seed.add_deny_rule().await;
    let denied = g.propose(tainted(g.seed.request())).await;
    assert_eq!(denied.outcome(), Outcome::Block, "{denied:?}");
    f.seed.cleanup().await;
    g.seed.cleanup().await;
}
