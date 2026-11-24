//! Follow-ups to `handoff_lift.rs`, through the public handlers (DB-gated on `DATABASE_URL`):
//! what a tainted `files@1:write` decides in enforce whatever path it names, and a tainted
//! hand-off of an unattended run passing while the woken agent's fetch of a new host is refused.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::Arc;

use common::gate::{Fixture, FETCH_HOST};
use common::room::{tainted_message, DelegatingPrincipals};
use guard_proto::guard::v1::{ActionRequest, GrantMode, JudgeVerdict, Outcome};
use policy_guard::config::GateMode;
use policy_guard::eval::gate::{REASON_UNATTENDED, STAGE_GATE};
use policy_guard::eval::REASON_HANDOFF_LIFTED;

/// Paths a files write may name: outside the agent's folder, and a folder of that name inside it.
const PATHS: [&str; 5] = [
    "/shared/x",
    "uploads/x",
    "../other-agent/x",
    "/etc/passwd",
    "/uploads/x",
];

/// A web-tainted `files@1:write` naming `path`.
fn tainted_write(f: &Fixture, path: &str) -> ActionRequest {
    let mut req = f.seed.request();
    req.taint = vec!["web".into()];
    req.tool_ref = "files@1:write".into();
    req.destination = "internal:files".into();
    req.arguments = format!(r#"{{"content":"x","path":"{path}"}}"#).into_bytes();
    req.credential_handle = String::new();
    req
}

async fn files_fixture(mode: GateMode) -> Option<Fixture> {
    let f = Fixture::new(mode).await?;
    f.h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("files".to_string(), GrantMode::Allow));
    Some(f)
}

#[tokio::test]
async fn enforce_decides_a_tainted_files_write_the_same_for_every_path() {
    let Some(f) = files_fixture(GateMode::Enforce).await else {
        return;
    };
    for path in PATHS {
        let out = f.propose(tainted_write(&f, path)).await;
        assert_eq!(out.outcome(), Outcome::Allow, "{path}: {out:?}");
        assert_eq!(out.approval_id, "", "{path}");
        let seen = f.h.judge.last.lock().unwrap().clone().unwrap();
        assert_eq!(seen.taint, ["web"], "{path}: judge input carries the taint");
    }
    assert_eq!(f.judge_calls(), PATHS.len());
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_judge_verdict_on_a_tainted_files_write_is_not_overridden_in_enforce() {
    for (verdict, expected) in [
        (JudgeVerdict::Ask, Outcome::Ask),
        (JudgeVerdict::Block, Outcome::Block),
    ] {
        let Some(f) = files_fixture(GateMode::Enforce).await else {
            return;
        };
        *f.h.judge.verdict.lock().unwrap() = Some(verdict);
        let out = f.propose(tainted_write(&f, "/shared/x")).await;
        assert_eq!(out.outcome(), expected, "{verdict:?}: {out:?}");
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn shadow_still_shows_the_judge_the_taint_of_a_files_write() {
    let Some(f) = files_fixture(GateMode::Shadow).await else {
        return;
    };
    f.propose(tainted_write(&f, "uploads/x")).await;
    let seen = f.h.judge.last.lock().unwrap().clone().unwrap();
    assert_eq!(seen.taint, ["web"]);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_unattended_tainted_hand_off_passes_and_the_woken_agents_new_host_fetch_is_refused() {
    let Some(mut f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let to = f.seed.sibling().await.agent;
    f.h.deps.principals = Arc::new(DelegatingPrincipals {
        targets: vec![to.clone()],
    });
    let mut message = tainted_message(&f.seed, &to);
    message.unattended = true;
    let handed = f.propose(message).await;
    assert_eq!(handed.outcome(), Outcome::Allow, "{handed:?}");
    assert_eq!(handed.reason, REASON_HANDOFF_LIFTED);
    assert_eq!(f.seed.count_rows("policy.approval").await, 0);

    // The woken agent has its own grants (web_fetch), not the sender's delegation targets.
    f.h.deps.principals = f.h.principals.clone();
    f.read_tools();
    let mut fetch = f.fetch();
    fetch.unattended = true;
    fetch.taint = vec!["web".into()];
    let refused = f.propose(fetch).await;
    assert_eq!(refused.outcome(), Outcome::Block, "{refused:?}");
    assert_eq!(
        (refused.stage.as_str(), refused.reason.as_str()),
        (STAGE_GATE, REASON_UNATTENDED)
    );
    assert_eq!(refused.approval_id, "");
    assert_eq!(f.seed.count_rows("policy.approval").await, 0);
    assert_eq!(f.pending_cards().await, 0);
    assert_eq!(f.refused_host_event().await, FETCH_HOST);
    f.seed.cleanup().await;
}
