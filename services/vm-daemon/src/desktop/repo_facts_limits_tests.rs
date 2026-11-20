//! Tests of the limits of `RepoFacts`: the cap on its stage and the one call a daemon runs at a
//! time. The scripted host of the other tests answers, behind a host that can hold the fetch and
//! fill the stage; nothing runs.

use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::Notify;

use super::super::super::session::{DesktopConfig, DesktopManager};
use super::super::super::verify::stage::FACTS_STAGE_MAX_BYTES;
use super::super::WorkspaceError;
use super::tests::{argv, request, run_dir, Fixture, ScriptHost};
use crate::host::{Cmd, Host, HostError, Limited, Limits, Output};

const TOO_LARGE: WorkspaceError = WorkspaceError::Limit("repo_too_large");
const BUSY: WorkspaceError = WorkspaceError::Limit("repo_facts_busy");

/// The scripted host, which also removes a run folder when told to. Its first fetch unit can be
/// held until released, and each fetch can leave a file of `grow` bytes (sparse) on the stage.
struct Gate {
    inner: Arc<ScriptHost>,
    hold: bool,
    grow: Option<u64>,
    entered: Notify,
    release: Notify,
    cleaned: Notify,
}

impl Gate {
    fn new(inner: Arc<ScriptHost>, hold: bool, grow: Option<u64>) -> Arc<Self> {
        let (entered, release, cleaned) = (Notify::new(), Notify::new(), Notify::new());
        Arc::new(Self {
            inner,
            hold,
            grow,
            entered,
            release,
            cleaned,
        })
    }
}

/// Whether `cmd` is a fetch unit of a facts stage.
fn is_fetch(cmd: &Cmd) -> bool {
    let unit = cmd.args.first().map_or("", String::as_str);
    cmd.program == "systemd-run" && unit.contains("-fetch")
}

/// The bare repository a fetch unit writes: what follows its `-C`.
fn stage_of(cmd: &Cmd) -> String {
    let argv = argv(cmd);
    let at = argv.iter().position(|a| a == "-C").unwrap();
    argv[at + 1].clone()
}

#[async_trait]
impl Host for Gate {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        let out = self.inner.run(cmd).await;
        if cmd.program == "rm" {
            let _ = fs::remove_dir_all(cmd.args.last().unwrap());
            self.cleaned.notify_one();
        }
        out
    }

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        if self.hold && cmd.args[0].ends_with("-fetch") {
            self.entered.notify_one();
            self.release.notified().await;
        }
        if let (Some(bytes), true) = (self.grow, is_fetch(cmd)) {
            let pack = format!("{}/objects/pack", stage_of(cmd));
            fs::create_dir_all(&pack).unwrap();
            let file = fs::File::create(format!("{pack}/tmp_pack")).unwrap();
            file.set_len(bytes).unwrap();
        }
        self.inner.run_limited(cmd, limits).await
    }

    fn exists(&self, path: &str) -> bool {
        self.inner.exists(path)
    }
}

/// The gate, except that a fetch unit makes its stage, kept here, and then panics.
struct Panics(Arc<Gate>, Mutex<String>);

#[async_trait]
impl Host for Panics {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        self.0.run(cmd).await
    }

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        if is_fetch(cmd) {
            fs::create_dir_all(stage_of(cmd)).unwrap();
            *self.1.lock().unwrap() = stage_of(cmd);
            panic!("the fetch panics");
        }
        self.0.run_limited(cmd, limits).await
    }

    fn exists(&self, path: &str) -> bool {
        self.0.exists(path)
    }
}

/// A second manager over the home root of `f`, so it shares the daemon's one slot with `f.m`,
/// running its commands through `gate`.
fn gated<H: Host + 'static>(f: &Fixture, gate: &Arc<H>) -> Arc<DesktopManager> {
    let cfg = DesktopConfig {
        run_root: format!("{}/.run", f.home_root),
        home_root: f.home_root.clone(),
        ..DesktopConfig::default()
    };
    Arc::new(DesktopManager::new(gate.clone(), cfg))
}

#[tokio::test]
async fn a_stage_that_reaches_the_cap_is_too_large_and_removed_whether_the_fetch_passed_or_not() {
    for status in [0, 1] {
        let f = Fixture::new();
        f.answer("-fetch --slice", status, "");
        let gate = Gate::new(f.host.clone(), false, Some(FACTS_STAGE_MAX_BYTES));
        assert_eq!(
            gated(&f, &gate).repo_facts(&request()).await,
            Err(TOO_LARGE)
        );
        let fetch = f.stage_unit("fetch").unwrap();
        assert!(f.stage_unit("fetch-head").is_none() && f.stage_unit("base").is_none());
        let run = run_dir(&f);
        assert_eq!(f.calls().pop().unwrap().program, "rm");
        assert!(stage_of(&fetch).starts_with(&run) && !Path::new(&run).exists());
    }
}

#[tokio::test]
async fn a_stage_under_the_cap_is_answered_and_the_fetch_is_one_pack_under_the_file_limit() {
    let f = Fixture::new();
    let gate = Gate::new(f.host.clone(), false, Some(FACTS_STAGE_MAX_BYTES - 1));
    assert!(gated(&f, &gate).repo_facts(&request()).await.is_ok());
    let fetch = f.stage_unit("fetch").unwrap();
    let limit = format!("LimitFSIZE={FACTS_STAGE_MAX_BYTES}");
    assert!(fetch.args.contains(&limit));
    assert_eq!(&argv(&fetch)[..3], ["git", "-c", "fetch.unpackLimit=1"]);
}

#[tokio::test]
async fn a_second_call_while_one_runs_is_busy_at_once_and_runs_nothing() {
    let f = Fixture::new();
    let gate = Gate::new(f.host.clone(), true, None);
    let m = gated(&f, &gate);
    let second = async {
        gate.entered.notified().await;
        let before = f.calls().len();
        assert_eq!(f.facts(&request()).await, Err(BUSY));
        assert_eq!(f.calls().len(), before);
        gate.release.notify_one();
    };
    let req = request();
    let (first, ()) = tokio::join!(m.repo_facts(&req), second);
    assert!(first.is_ok());
    assert!(
        f.facts(&request()).await.is_ok(),
        "the slot is back after a success"
    );
}

#[tokio::test]
async fn the_slot_is_back_after_an_error() {
    let f = Fixture::new();
    f.answer("-fetch --slice", 1, "");
    f.answer("-fetch-head --slice", 1, "");
    assert_eq!(f.facts(&request()).await, Err(WorkspaceError::GitFailed));
    f.answer("-fetch --slice", 0, "");
    assert!(f.facts(&request()).await.is_ok());
}

#[tokio::test]
async fn a_caller_that_goes_away_leaves_the_slot_held_until_the_stage_is_removed() {
    let f = Fixture::new();
    let gate = Gate::new(f.host.clone(), true, None);
    let m = gated(&f, &gate);
    tokio::select! {
        _ = crate::api_repo_facts::repo_facts(&m, request()) => panic!("the fetch is held"),
        () = gate.entered.notified() => {}
    }
    assert_eq!(f.facts(&request()).await, Err(BUSY));
    assert!(f.calls().iter().all(|c| c.program != "rm"));
    gate.release.notify_one();
    gate.cleaned.notified().await;
    // The call's task ends right after its removal; one turn lets it give the slot back.
    tokio::task::yield_now().await;
    assert!(f.facts(&request()).await.is_ok());
}

#[tokio::test(start_paused = true)]
async fn a_panic_while_staging_still_removes_the_stage() {
    let f = Fixture::new();
    let gate = Gate::new(f.host.clone(), false, None);
    let host = Arc::new(Panics(gate.clone(), Mutex::default()));
    let m = gated(&f, &host);
    let call = tokio::spawn(async move { m.repo_facts(&request()).await });
    assert!(call.await.unwrap_err().is_panic());
    // The paused clock moves only once nothing else can run, so this waits for no real time.
    let cleaned = tokio::time::timeout(Duration::from_secs(60), gate.cleaned.notified()).await;
    assert!(cleaned.is_ok(), "the stage is never removed");
    let (stage, run) = (host.1.lock().unwrap().clone(), run_dir(&f));
    assert!(
        stage.starts_with(&run) && !Path::new(&run).exists(),
        "{stage} {run}"
    );
}
