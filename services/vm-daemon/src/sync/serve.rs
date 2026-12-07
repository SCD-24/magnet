//! The task that starts the `/shared` sync once the shared root exists.

use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tonic::transport::Channel;

use super::health::sync_health;
use super::{
    gid_of_group, watch, GrpcShared, HttpObjectStore, PasswdResolver, SyncConfig, SyncHealth,
    Syncer,
};
use crate::shared_disk::{read_mountinfo, root_ready};

/// Wait between checks that the shared root exists.
const ROOT_POLL: Duration = Duration::from_secs(5);

/// Waits for `/shared` to exist (the desktop provisioning creates it), then watches and syncs it
/// until `shutdown` resolves, moving bytes through `store` and talking to the Computer Runtime
/// over `runtime`.
pub fn serve(
    cfg: SyncConfig,
    runtime: Channel,
    store: HttpObjectStore,
    shutdown: impl Future<Output = ()> + Send + 'static,
) {
    let health = sync_health();
    let task = tokio::spawn(watch_and_sync(
        cfg,
        runtime,
        store,
        shutdown,
        health.clone(),
    ));
    // The sync task must outlive the daemon: if it dies (a panic) health says so.
    tokio::spawn(async move { report_end(task.await, &health) });
}

/// What `/healthz` says when the sync task ended with `result`: an error is a panic or a cancel.
/// The panic message stays in the log; the unauthenticated endpoint gets a fixed code.
fn report_end(result: Result<(), tokio::task::JoinError>, health: &SyncHealth) {
    if let Err(e) = result {
        tracing::error!(error = %e, "the /shared sync task died");
        health.failed("the /shared sync task died");
    }
}

/// The task [`serve`] starts.
async fn watch_and_sync(
    mut cfg: SyncConfig,
    runtime: Channel,
    store: HttpObjectStore,
    shutdown: impl Future<Output = ()>,
    health: SyncHealth,
) {
    tokio::pin!(shutdown);
    // A root on the shared disk counts only while the disk is mounted (fail closed).
    while !(cfg.root.is_dir() && root_ready(&cfg.root, read_mountinfo)) {
        tokio::select! {
            () = &mut shutdown => return,
            () = tokio::time::sleep(ROOT_POLL) => {}
        }
    }
    if cfg.gid.is_none() {
        let groups = std::fs::read_to_string("/etc/group").unwrap_or_default();
        cfg.gid = gid_of_group(&groups, crate::shared::SHARED_GROUP);
    }
    let Some(source) = open_watch(&cfg.root, &health) else {
        return;
    };
    let api = Arc::new(GrpcShared::new(runtime));
    let agents = Arc::new(PasswdResolver::system());
    Syncer::new(cfg, api, Arc::new(store), agents)
        .with_health(health)
        .run(source, shutdown)
        .await;
}

/// The watch of `root`; `None` when it cannot be set up: that is logged and `health` reports it,
/// since no upload and no pull happens for the life of the daemon.
fn open_watch(root: &Path, health: &SyncHealth) -> Option<Box<dyn super::EventSource>> {
    watch::open(root, health.clone())
        .inspect_err(|e| {
            tracing::error!(error = %e, "cannot watch /shared: sync disabled");
            health.failed("cannot watch /shared: sync disabled");
        })
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_watch_that_cannot_open_is_reported_by_health() {
        let health = SyncHealth::default();
        let missing = Path::new("/nonexistent-shared-root-for-m10");
        assert!(open_watch(missing, &health).is_none());
        let problem = health.problem().expect("health must report the dead sync");
        // A fixed code: the io error (it names paths and errno) is logged, not served.
        assert_eq!(problem, "cannot watch /shared: sync disabled");
    }

    #[tokio::test]
    async fn a_sync_task_that_panicked_is_reported_without_its_message() {
        let health = SyncHealth::default();
        let task = tokio::spawn(async { panic!("secret detail /var/lib/token") });
        report_end(task.await, &health);
        let problem = health.problem().expect("the dead task must be reported");
        assert_eq!(problem, "the /shared sync task died");
    }

    #[tokio::test]
    async fn a_sync_task_that_ended_normally_is_not_reported() {
        let health = SyncHealth::default();
        let task = tokio::spawn(async {});
        report_end(task.await, &health);
        assert_eq!(health.problem(), None);
    }
}
