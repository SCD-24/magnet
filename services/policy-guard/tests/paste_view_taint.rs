//! A `files@1:view` of the user's own pasted text writes no `web` label to the task's taint floor
//! (DB-gated on `DATABASE_URL`, run as the Guard's login, so its column grants are exercised); any
//! other view, and a failed lookup, still writes `["web"]`. The matching itself is unit-tested in
//! `src/eval/paste_view_tests.rs`.
#![allow(clippy::result_large_err)]
mod common;
#[path = "common/log_capture.rs"]
mod log_capture;

use std::sync::Arc;

use common::gate::Fixture;
use common::paste::{
    attachment, floor, message, remove_uploads, start_task_from, store_upload, upload_path,
    view_of, TEXT_PLAIN,
};
use common::DbPrincipals;
use guard_proto::guard::v1::{ActionRequest, Outcome};
use log_capture::{start_log_capture, take_log};
use policy_guard::config::GateMode;

/// The warning a failed paste lookup logs.
const LOOKUP_FAILED: &str = "paste view lookup failed";
/// The `files` action a view is granted by.
const VIEW: &str = "view";

/// An enforcing fixture whose agent's stored `files` grant lists `view`, and whose tools read.
async fn viewing() -> Option<Fixture> {
    let mut f = Fixture::new(GateMode::Enforce).await?;
    f.read_tools();
    f.h.deps.principals = Arc::new(DbPrincipals {
        pool: f.seed.pool.clone(),
    });
    f.seed.add_grant("files").await;
    f.seed.set_grant_actions("files", Some(&[VIEW])).await;
    Some(f)
}

/// Proposes `req`, asserts it is allowed and returns the task's floor afterwards.
async fn floor_after(f: &Fixture, req: ActionRequest) -> Vec<String> {
    let out = f.propose(req).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    floor(&f.seed).await
}

async fn cleanup(f: &Fixture) {
    remove_uploads(&f.seed).await;
    f.seed.cleanup_grants().await;
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_view_of_the_users_own_paste_leaves_the_floor_empty() {
    let Some(f) = viewing().await else {
        return;
    };
    let path = upload_path(&f.seed);
    store_upload(&f.seed, &path, TEXT_PLAIN).await;
    let own = message(&f.seed, &[attachment(&path, true)]).await;
    start_task_from(&f.seed, &own).await;
    assert_eq!(
        floor_after(&f, view_of(&f.seed, &path)).await,
        Vec::<String>::new()
    );
    cleanup(&f).await;
}

#[tokio::test]
async fn a_paste_on_another_message_still_taints() {
    let Some(f) = viewing().await else {
        return;
    };
    let path = upload_path(&f.seed);
    store_upload(&f.seed, &path, TEXT_PLAIN).await;
    message(&f.seed, &[attachment(&path, true)]).await;
    let own = message(&f.seed, &[attachment(&upload_path(&f.seed), true)]).await;
    start_task_from(&f.seed, &own).await;
    assert_eq!(floor_after(&f, view_of(&f.seed, &path)).await, ["web"]);
    cleanup(&f).await;
}

#[tokio::test]
async fn a_non_paste_upload_still_taints() {
    let Some(f) = viewing().await else {
        return;
    };
    let path = upload_path(&f.seed);
    store_upload(&f.seed, &path, TEXT_PLAIN).await;
    let own = message(&f.seed, &[attachment(&path, false)]).await;
    start_task_from(&f.seed, &own).await;
    assert_eq!(floor_after(&f, view_of(&f.seed, &path)).await, ["web"]);
    cleanup(&f).await;
}

/// The stored-file read fails on the server (a NUL byte is not valid text, so Postgres refuses the
/// bound path): the decision, in its own transaction, is still recorded, and with the `web` label.
#[tokio::test]
async fn a_failed_lookup_still_taints() {
    let Some(f) = viewing().await else {
        return;
    };
    let path = upload_path(&f.seed);
    let own = message(&f.seed, &[attachment(&path, true)]).await;
    start_task_from(&f.seed, &own).await;
    start_log_capture();
    let broken = view_of(&f.seed, &format!("{path}\u{0}"));
    assert_eq!(floor_after(&f, broken).await, ["web"]);
    let log = take_log();
    assert!(log.contains(LOOKUP_FAILED), "{log}");
    assert!(!log.contains(&path), "the log names no path: {log}");
    cleanup(&f).await;
}
