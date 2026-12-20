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

const LOOKUP_FAILED: &str = "paste view lookup failed";
const VIEW: &str = "view";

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
