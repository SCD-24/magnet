//! A scope refusal moves the file to the writer's `misplaced/` folder and restores what the
//! server holds, against a small fake server that allows only `agents/<writer>/`.

use std::collections::BTreeMap;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;

use super::super::{AgentResolver, FsChange, FsEvent, SyncConfig, Syncer, DEBOUNCE, FILE_MODE};
use fake::Server;

mod fake;

const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAA";
const UID: u32 = 20_001;
/// Debounce windows run by [`Env::settle`]: the event, then the upload a refusal queues.
const ROUNDS: u32 = 4;

struct Agents(bool);

impl AgentResolver for Agents {
    fn agent_for_uid(&self, uid: u32) -> Option<String> {
        (self.0 && uid == UID).then(|| AGENT.into())
    }

    fn any_agent(&self) -> Option<String> {
        self.0.then(|| AGENT.into())
    }

    fn has_agent(&self, agent_id: &str) -> bool {
        self.0 && agent_id == AGENT
    }
}

struct Env {
    dir: tempfile::TempDir,
    server: Arc<Server>,
    syncer: Syncer,
    now: Instant,
}

fn env_with(agents: bool) -> Env {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let mut cfg = SyncConfig::new("USER".into(), "VM".into());
    cfg.root = dir.path().join("shared");
    cfg.cursor_path = dir.path().join("state/shared.cursor");
    let server = Arc::new(Server::default());
    let syncer = Syncer::new(
        cfg,
        server.clone(),
        server.clone(),
        Arc::new(Agents(agents)),
    );
    Env {
        dir,
        server,
        syncer,
        now: Instant::now(),
    }
}

fn env() -> Env {
    env_with(true)
}

fn own(rel: &str) -> String {
    format!("agents/{AGENT}/{rel}")
}

fn aside(rel: &str) -> String {
    own(&format!("misplaced/{rel}"))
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

    fn read(&self, rel: &str) -> Option<String> {
        std::fs::read_to_string(self.path(rel)).ok()
    }

    fn rename(&self, from: &str, to: &str) {
        std::fs::create_dir_all(self.path(to).parent().unwrap()).unwrap();
        std::fs::rename(self.path(from), self.path(to)).unwrap();
    }

    /// Feeds one event and runs the debounce windows it and its follow-ups need.
    async fn settle(&mut self, change: FsChange) {
        let uid = Some(UID);
        self.syncer.ingest(FsEvent { change, uid }, self.now);
        for _ in 0..ROUNDS {
            self.now += DEBOUNCE + Duration::from_millis(1);
            self.syncer.flush_due(self.now).await;
        }
    }

    async fn written(&mut self, rel: &str) {
        self.settle(FsChange::Written { path: rel.into() }).await;
    }

    async fn moved(&mut self, from: &str, to: &str) {
        self.rename(from, to);
        let (from, to) = (from.into(), to.into());
        self.settle(FsChange::Moved { from, to }).await;
    }

    /// Puts `rel` on the server and on disk, as synced, whatever the scope.
    async fn synced(&mut self, rel: &str, content: &str) {
        self.server.write(rel, content);
        self.syncer.pull().await.unwrap();
        assert_eq!(self.read(rel).as_deref(), Some(content));
    }
}

#[tokio::test]
async fn a_refused_put_or_commit_moves_the_file_to_misplaced_and_syncs_it() {
    for at_commit in [false, true] {
        let mut env = env();
        env.server.refuse_at_commit(at_commit);
        env.write("d/top.txt", "mine");
        env.written("d/top.txt").await;
        let dest = aside("d/top.txt");
        assert_eq!(env.read("d/top.txt"), None, "at_commit {at_commit}");
        assert_eq!(env.read(&dest).as_deref(), Some("mine"));
        assert_eq!(env.server.files(), BTreeMap::from([(dest, "mine".into())]));
    }
}

#[tokio::test]
async fn the_moved_file_is_group_writable() {
    let mut env = env();
    env.write("top.txt", "x");
    env.written("top.txt").await;
    let meta = std::fs::metadata(env.path(&aside("top.txt"))).unwrap();
    assert_eq!(meta.permissions().mode() & 0o777, FILE_MODE);
}

#[tokio::test]
async fn a_refused_edit_of_a_server_file_restores_the_server_version() {
    let mut env = env();
    env.synced("top.txt", "theirs").await;
    env.write("top.txt", "mine");
    env.written("top.txt").await;
    assert_eq!(env.read("top.txt").as_deref(), Some("theirs"));
    assert_eq!(env.read(&aside("top.txt")).as_deref(), Some("mine"));
}

#[tokio::test]
async fn an_earlier_misplaced_file_is_never_overwritten() {
    let mut env = env();
    for content in ["one", "two"] {
        env.write("top.txt", content);
        env.written("top.txt").await;
    }
    assert_eq!(env.read(&aside("top.txt")).as_deref(), Some("one"));
    assert_eq!(env.read(&aside("top (2).txt")).as_deref(), Some("two"));
    assert_eq!(env.server.files().len(), 2);
}

#[tokio::test]
async fn a_refused_move_out_of_the_own_folder_moves_aside_and_restores_the_source() {
    let mut env = env();
    env.synced(&own("a.txt"), "data").await;
    env.moved(&own("a.txt"), "a.txt").await;
    assert_eq!(env.read("a.txt"), None);
    assert_eq!(env.read(&aside("a.txt")).as_deref(), Some("data"));
    assert_eq!(env.read(&own("a.txt")).as_deref(), Some("data"));
    assert_eq!(env.server.files().len(), 2);
}

#[tokio::test]
async fn a_refused_move_into_the_own_folder_keeps_the_target_and_uploads_it() {
    let mut env = env();
    env.synced("a.txt", "data").await;
    env.moved("a.txt", &own("a.txt")).await;
    assert_eq!(env.read(&own("a.txt")).as_deref(), Some("data"));
    assert_eq!(env.read("a.txt").as_deref(), Some("data"));
    assert_eq!(env.read(&aside("a.txt")), None);
    assert_eq!(env.server.files().len(), 2);
}

#[tokio::test]
async fn a_refused_directory_move_handles_every_file() {
    let mut env = env();
    env.synced("d/a", "1").await;
    env.synced("d/b", "2").await;
    env.moved("d", "e").await;
    for (name, content) in [("a", "1"), ("b", "2")] {
        let (old, new) = (format!("d/{name}"), format!("e/{name}"));
        assert_eq!(env.read(&old).as_deref(), Some(content));
        assert_eq!(env.read(&new), None);
        assert_eq!(env.read(&aside(&new)).as_deref(), Some(content));
    }
}

#[tokio::test]
async fn a_refused_delete_brings_the_server_copies_back() {
    let mut env = env();
    env.synced("d/a", "1").await;
    env.synced("d/b", "2").await;
    std::fs::remove_dir_all(env.path("d")).unwrap();
    env.settle(FsChange::Deleted { path: "d".into() }).await;
    assert_eq!(env.read("d/a").as_deref(), Some("1"));
    assert_eq!(env.read("d/b").as_deref(), Some("2"));
}

#[tokio::test]
async fn a_refused_rescan_moves_the_file_too() {
    let mut env = env();
    env.write("top.txt", "x");
    env.settle(FsChange::Rescan).await;
    assert_eq!(env.read("top.txt"), None);
    assert_eq!(env.read(&aside("top.txt")).as_deref(), Some("x"));
}

#[tokio::test]
async fn another_permission_denial_moves_nothing() {
    let mut env = env();
    env.server.refuse_with("caller_not_allowed");
    env.write("top.txt", "x");
    env.written("top.txt").await;
    assert_eq!(env.read("top.txt").as_deref(), Some("x"));
    assert_eq!(env.read(&aside("top.txt")), None);
}

#[tokio::test]
async fn an_unattributable_write_stays_where_it_is() {
    let mut env = env_with(false);
    env.write("top.txt", "x");
    env.written("top.txt").await;
    assert_eq!(env.read("top.txt").as_deref(), Some("x"));
    assert_eq!(env.server.puts(), 0);
}

#[tokio::test]
async fn a_refusal_inside_the_own_folder_does_not_loop() {
    let mut env = env();
    env.server.refuse_everything();
    let rel = aside("top.txt");
    env.write(&rel, "x");
    env.written(&rel).await;
    assert_eq!(env.read(&rel).as_deref(), Some("x"));
    assert_eq!(env.server.puts(), 1);
    assert_eq!(env.syncer.next_due(), None);
}

#[tokio::test]
async fn a_symlinked_misplaced_folder_is_not_followed() {
    let mut env = env();
    let outside = env.dir.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::create_dir_all(env.path(&own(""))).unwrap();
    symlink(&outside, env.path(&own("misplaced"))).unwrap();
    env.write("top.txt", "x");
    env.written("top.txt").await;
    assert_eq!(env.read("top.txt").as_deref(), Some("x"));
    assert_eq!(std::fs::read_dir(outside).unwrap().count(), 0);
}
