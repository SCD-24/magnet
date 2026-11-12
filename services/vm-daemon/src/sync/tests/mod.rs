//! In-process tests: a fake Computer Runtime (rpcs and object store in one) and a temp-dir
//! `/shared`; no docker, no fanotify, no root.

#![allow(clippy::assert_is_empty, clippy::similar_names)]

use std::collections::{BTreeMap, HashMap};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use async_trait::async_trait;
use guard_proto::computer::v1::{
    CommitSharedFileRequest, DeleteSharedFileRequest, ListSharedChangesRequest,
    ListSharedChangesResponse, MoveSharedFileRequest, PutSharedFileRequest, PutSharedFileResponse,
    SharedFile, SharedFileChange,
};
use tokio::sync::mpsc;
use tokio::time::Instant;
use tonic::Code;

use super::*;
use fake::Fake;

const AGENT_A: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAA";
const AGENT_B: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAB";
const UID_A: u32 = 20_001;
const UID_B: u32 = 20_002;

struct Agents {
    any: Option<String>,
}

impl AgentResolver for Agents {
    fn agent_for_uid(&self, uid: u32) -> Option<String> {
        match uid {
            UID_A => Some(AGENT_A.into()),
            UID_B => Some(AGENT_B.into()),
            _ => None,
        }
    }

    fn any_agent(&self) -> Option<String> {
        self.any.clone()
    }

    fn has_agent(&self, agent_id: &str) -> bool {
        [AGENT_A, AGENT_B].contains(&agent_id)
    }
}

struct Env {
    dir: tempfile::TempDir,
    fake: Arc<Fake>,
    syncer: Syncer,
    t0: Instant,
}

fn config(dir: &Path) -> SyncConfig {
    let mut cfg = SyncConfig::new("USER".into(), "VM".into());
    cfg.root = dir.join("shared");
    cfg.cursor_path = dir.join("state/shared.cursor");
    cfg
}

fn syncer(cfg: SyncConfig, fake: &Arc<Fake>, any: Option<&str>) -> Syncer {
    Syncer::new(
        cfg,
        fake.clone(),
        fake.clone(),
        Arc::new(Agents {
            any: any.map(Into::into),
        }),
    )
}

fn env() -> Env {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    let syncer = syncer(config(dir.path()), &fake, Some(AGENT_A));
    Env {
        dir,
        fake,
        syncer,
        t0: Instant::now(),
    }
}

impl Env {
    fn path(&self, rel: &str) -> PathBuf {
        self.dir.path().join("shared").join(rel)
    }

    fn write(&self, rel: &str, content: &str) {
        let p = self.path(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, content).unwrap();
    }

    fn read(&self, rel: &str) -> String {
        std::fs::read_to_string(self.path(rel)).unwrap()
    }

    /// Feeds an event at `t0 + at_ms`.
    fn event(&mut self, change: FsChange, uid: Option<u32>, at_ms: u64) {
        let at = self.t0 + Duration::from_millis(at_ms);
        self.syncer.ingest(FsEvent { change, uid }, at);
    }

    async fn flush(&mut self, at_ms: u64) {
        self.syncer
            .flush_due(self.t0 + Duration::from_millis(at_ms))
            .await;
    }

    /// Feeds one event and lets its debounce window close.
    async fn settle(&mut self, change: FsChange, uid: Option<u32>) {
        self.event(change, uid, 0);
        self.flush(500).await;
    }
}

fn written(p: &str) -> FsChange {
    FsChange::Written { path: p.into() }
}

fn deleted(p: &str) -> FsChange {
    FsChange::Deleted { path: p.into() }
}

fn moved(from: &str, to: &str) -> FsChange {
    FsChange::Moved {
        from: from.into(),
        to: to.into(),
    }
}

mod attribution;
mod conflict;
mod events;
mod fake;
mod flush;
mod local_only;
mod pull;
mod push;
mod run;
mod safety;
mod state;
mod tombstone;
