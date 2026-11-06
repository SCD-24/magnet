//! The task taint floor through the public handlers (DB-gated on `DATABASE_URL`, run as the Guard's
//! login): in enforce an ALLOW of an outside-content call grows `runtime.task.inherited_taint`, so a
//! later send whose request omits taint still asks; off and shadow write nothing. The labels per
//! call are in `eval/taint.rs`, `policy.taint_task` itself in `packages/db/src/guard-taint.db.test.ts`.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;

use common::gate::{files_read, Fixture, FETCH_HOST};
use guard_proto::guard::v1::{ActionOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::config::GateMode;
use policy_guard::eval::REASON_AGENT_SKIP_ALL_TAINT_LIFTED;

/// The task's stored taint floor, read as the seeding role.
async fn floor(f: &Fixture) -> Vec<String> {
    let mut tx = f.seed.tx().await;
    let (labels,): (Vec<String>,) =
        sqlx::query_as("SELECT inherited_taint FROM runtime.task WHERE id = $1::text")
            .bind(&f.seed.task)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    labels
}

/// `mode` with read tools and the fetch host allowlisted, so a `web_fetch` is allowed.
async fn fetching(mode: GateMode) -> Option<Fixture> {
    let f = Fixture::new(mode).await?;
    f.read_tools();
    f.allowlist(FETCH_HOST).await;
    Some(f)
}

/// Proposes the fixture's `web_fetch` and asserts it is allowed.
async fn fetch_allowed(f: &Fixture) {
    let out = f.propose(f.fetch()).await;
    assert_eq!(out.outcome(), Outcome::Allow, "fetch: {out:?}");
}

/// The default connector send with an empty request taint, as a worker that drops it sends it.
async fn send(f: &Fixture) -> ActionOutcome {
    f.h.risk.read.store(false, Ordering::SeqCst);
    let req: ActionRequest = f.seed.request();
    assert_eq!(req.taint, Vec::<String>::new());
    f.propose(req).await
}

fn assert_taint_ask(out: &ActionOutcome) {
    assert_eq!(out.outcome(), Outcome::Ask, "{out:?}");
    assert_eq!(
        (out.stage.as_str(), out.reason.as_str()),
        ("taint", "tainted_input")
    );
}

#[tokio::test]
async fn enforce_fetch_grows_the_floor_so_a_later_untainted_send_asks() {
    let Some(f) = fetching(GateMode::Enforce).await else {
        return;
    };
    f.seed.add_rule("allow", false).await;
    let before = send(&f).await;
    assert_eq!(
        before.outcome(),
        Outcome::Allow,
        "before the fetch: {before:?}"
    );
    f.read_tools();
    fetch_allowed(&f).await;
    assert_eq!(floor(&f).await, ["web"]);
    f.read_tools();
    fetch_allowed(&f).await;
    assert_eq!(floor(&f).await, ["web"], "a second fetch adds nothing");
    assert_taint_ask(&send(&f).await);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn off_and_shadow_write_no_floor() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let Some(f) = fetching(mode).await else {
            return;
        };
        fetch_allowed(&f).await;
        assert_eq!(floor(&f).await, Vec::<String>::new(), "{mode:?}");
        let out = send(&f).await;
        assert_eq!(out.outcome(), Outcome::Allow, "{mode:?}: {out:?}");
        f.seed.cleanup().await;
    }
}

/// A `files@1:read` of `path`.
fn read_of(f: &Fixture, path: &str) -> ActionRequest {
    let mut req = files_read(&f.seed);
    req.arguments = format!(r#"{{"path":"{path}"}}"#).into_bytes();
    req
}

#[tokio::test]
async fn enforce_own_folder_read_is_untainted_and_a_shared_root_read_is() {
    let Some(f) = fetching(GateMode::Enforce).await else {
        return;
    };
    f.h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("files".to_string(), GrantMode::Allow));
    let own = f.propose(read_of(&f, "a.txt")).await;
    assert_eq!(own.outcome(), Outcome::Allow, "own folder: {own:?}");
    assert_eq!(floor(&f).await, Vec::<String>::new());
    let shared = f.propose(read_of(&f, "/shared/a.txt")).await;
    assert_eq!(shared.outcome(), Outcome::Allow, "shared root: {shared:?}");
    assert_eq!(floor(&f).await, ["web"]);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn agent_skip_all_still_lifts_the_ask_of_a_floor_tainted_send() {
    let Some(f) = fetching(GateMode::Enforce).await else {
        return;
    };
    fetch_allowed(&f).await;
    assert_eq!(floor(&f).await, ["web"]);
    f.agent_skip_all_on().await;
    let lifted = send(&f).await;
    assert_eq!(lifted.outcome(), Outcome::Allow, "{lifted:?}");
    assert_eq!(
        (lifted.stage.as_str(), lifted.reason.as_str()),
        ("taint", REASON_AGENT_SKIP_ALL_TAINT_LIFTED)
    );
    f.seed.cleanup().await;
}
