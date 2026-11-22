//! The task that starts the `/shared` sync once the shared root exists.

use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tonic::transport::Channel;

use super::{gid_of_group, watch, GrpcShared, HttpObjectStore, PasswdResolver, SyncConfig, Syncer};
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
    tokio::spawn(watch_and_sync(cfg, runtime, store, shutdown));
}

/// The task [`serve`] starts.
async fn watch_and_sync(
    mut cfg: SyncConfig,
    runtime: Channel,
    store: HttpObjectStore,
    shutdown: impl Future<Output = ()>,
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
    let Some(source) = open_watch(&cfg.root) else {
        return;
    };
    let api = Arc::new(GrpcShared::new(runtime));
    let agents = Arc::new(PasswdResolver::system());
    Syncer::new(cfg, api, Arc::new(store), agents)
        .run(source, shutdown)
        .await;
}

/// The watch of `root`; `None` (logged) when it cannot be set up.
fn open_watch(root: &Path) -> Option<Box<dyn super::EventSource>> {
    watch::open(root)
        .inspect_err(|e| tracing::error!(error = %e, "cannot watch /shared: sync disabled"))
        .ok()
}
