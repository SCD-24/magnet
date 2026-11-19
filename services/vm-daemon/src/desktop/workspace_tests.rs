//! Tests of the sub-agent workspaces: the commands the daemon runs as the agent and their order
//! (fake host), with the folder checks made against a temp home.

use std::fs;
use std::os::unix::fs::symlink;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use super::super::session::{DesktopConfig, DesktopManager};
use super::super::session_tests::{AGENT, USER};
use super::filters::GUARD_PROBE;
use super::{FinishedWorkspace, PreparedWorkspace, WorkspaceError, DEVFLOW, WRITE_MARKER_SCRIPT};
use crate::error::DesktopError;
use crate::host::{Cmd, FakeHost, Host, HostError, Limited, LimitedReply, Limits, Output};

pub(super) const ID: &str = "01arz3ndektsv4rrffq69g5faw";
pub(super) const SUB: &str = "01BX5ZZKBKACTAV9WEVGEMMVRZ";
pub(super) const SUB_LOWER: &str = "01bx5zzkbkactav9wevgemmvrz";
const PATH: &str = "~/.sub-agents/01bx5zzkbkactav9wevgemmvrz";
pub(super) const BRANCH: &str = "sub/01bx5zzkbkactav9wevgemmvrz";
pub(super) const BRANCH_REF: &str = "refs/heads/sub/01bx5zzkbkactav9wevgemmvrz";
/// What goes before a guarded subcommand when the repository names no filter.
pub(super) const NO_FILTERS: &str = "-c merge.renormalize=false";
pub(super) const SHA: &str = "0123456789abcdef0123456789abcdef01234567";
pub(super) const OTHER_SHA: &str = "89abcdef0123456789abcdef0123456789abcdef";

type Made = Result<PreparedWorkspace, WorkspaceError>;
pub(super) type Ended = Result<FinishedWorkspace, WorkspaceError>;

const REFUSED: Made = Err(WorkspaceError::Refused);
pub(super) const GONE: Ended = Ok(FinishedWorkspace {
    kept: false,
    head_sha: String::new(),
});

/// A [`FakeHost`] whose folder commands act on the temp home: `worktree add` and `install -d`
/// make the folder they name (unless `inert`), `rmdir` removes it when it is empty. It yields
/// before every command, so calls that are not serialised interleave.
struct ActingHost {
    fake: Arc<FakeHost>,
    inert: AtomicBool,
}

#[async_trait]
impl Host for ActingHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        self.fake.run(cmd).await
    }

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        tokio::task::yield_now().await;
        let has = |word: &str| cmd.args.iter().any(|a| a == word);
        match cmd.args.as_slice() {
            [.., dir] if has("/bin/rmdir") => drop(fs::remove_dir(dir)),
            _ if self.inert.load(Ordering::SeqCst) => {}
            [.., dir] if has("/usr/bin/install") => fs::create_dir_all(dir).unwrap(),
            [.., dir, _] if has("worktree") && has("add") => fs::create_dir_all(dir).unwrap(),
            _ => {}
        }
        self.fake.run_limited(cmd, limits).await
    }

    fn exists(&self, path: &str) -> bool {
        self.fake.exists(path)
    }
}

/// A manager over a temp home root where the agent's home holds the folder `repo`.
pub(super) struct Fixture {
    pub(super) host: Arc<FakeHost>,
    acting: Arc<ActingHost>,
    pub(super) m: DesktopManager,
    pub(super) home: String,
    _root: tempfile::TempDir,
}

impl Fixture {
    pub(super) fn new() -> Self {
        Self::over(|host| host)
    }

    /// [`Self::new`] with the manager on the host `wrap` makes of this one.
    pub(super) fn over(wrap: impl FnOnce(Arc<dyn Host>) -> Arc<dyn Host>) -> Self {
        let root = tempfile::tempdir().unwrap();
        let home_root = root.path().to_str().unwrap().to_string();
        let home = format!("{home_root}/{USER}");
        fs::create_dir_all(format!("{home}/repo")).unwrap();
        let host = Arc::new(FakeHost::new());
        let cfg = DesktopConfig {
            run_root: format!("{home_root}/.run"),
            home_root,
            ..DesktopConfig::default()
        };
        let (fake, inert) = (host.clone(), AtomicBool::new(false));
        let acting = Arc::new(ActingHost { fake, inert });
        let m = DesktopManager::new(wrap(acting.clone()), cfg);
        let fixture = Self {
            host,
            acting,
            m,
            home,
            _root: root,
        };
        // No marker yet: the read of it fails.
        fixture.reply(1, 1, "");
        fixture
    }

    /// [`Self::new`] with the workspace folder already in place.
    pub(super) fn with_workspace() -> Self {
        let fixture = Self::new();
        fs::create_dir_all(fixture.dir()).unwrap();
        fixture
    }

    pub(super) fn dir(&self) -> String {
        format!("{}/.sub-agents/{SUB_LOWER}", self.home)
    }

    pub(super) fn repo(&self) -> String {
        format!("{}/repo", self.home)
    }

    /// Scripts the `n`th workspace unit of this manager: its exit and stdout, or (`None`) a hang.
    pub(super) fn script(&self, n: u32, exit: Option<i32>, stdout: &str) {
        let reply = LimitedReply {
            status: exit.unwrap_or(0),
            stdout: stdout.into(),
            stderr: Vec::new(),
            hangs: exit.is_none(),
        };
        let unit = format!("systemd-run --unit=magnet-ws-{ID}-{n} ");
        self.host.reply_limited(&unit, reply);
    }

    pub(super) fn reply(&self, n: u32, status: i32, stdout: &str) {
        self.script(n, Some(status), stdout);
    }

    /// What each workspace unit ran: its argv after `--`, as one line.
    pub(super) fn ran(&self) -> Vec<String> {
        let calls = self.host.calls().into_iter();
        let units = calls.filter(|c| c.program == "systemd-run");
        let argv = |c: Cmd| c.args[c.args.iter().position(|a| a == "--").unwrap() + 1..].join(" ");
        units.map(argv).collect()
    }

    pub(super) async fn prepare(&self, repo_path: &str, base_ref: &str) -> Made {
        let made = (self.m).prepare_workspace(AGENT, SUB, repo_path, base_ref, "req-1");
        made.await
    }

    pub(super) async fn finish(&self, repo_path: &str) -> Ended {
        self.m.finish_workspace(AGENT, SUB, SHA, repo_path).await
    }
}

pub(super) fn git(repo: &str, args: &str) -> String {
    format!("{DEVFLOW} --repo {repo} git -- {args}")
}

/// The probe of the config of `folder`, as a unit runs it (`$` escaped for systemd).
pub(super) fn probe(folder: &str) -> String {
    git(folder, &GUARD_PROBE.join(" ").replace('$', "$$"))
}

pub(super) fn kept(head_sha: &str) -> FinishedWorkspace {
    let (kept, head_sha) = (true, head_sha.to_string());
    FinishedWorkspace { kept, head_sha }
}

pub(super) fn made(kind: &str, branch: &str, base_sha: &str) -> PreparedWorkspace {
    PreparedWorkspace {
        path: PATH.into(),
        kind: kind.into(),
        branch: branch.into(),
        base_sha: base_sha.into(),
    }
}

pub(super) fn marker_json(base_sha: &str) -> Value {
    json!({"path": PATH, "kind": "worktree", "branch": BRANCH, "base_sha": base_sha})
}

fn is_invalid<T>(result: &Result<T, WorkspaceError>) -> bool {
    matches!(result, Err(WorkspaceError::Invalid(_)))
}

#[tokio::test]
async fn prepare_adds_a_worktree_on_a_new_branch_and_writes_the_marker() {
    let f = Fixture::new();
    f.reply(2, 0, &format!("{SHA}\n"));
    let worktree = made("worktree", BRANCH, SHA);
    assert_eq!(f.prepare("~/repo", "main").await, Ok(worktree));
    let (dir, repo) = (f.dir(), f.repo());
    let requests = format!("{}/.sub-agents/.requests", f.home);
    let add = format!("worktree add -b {BRANCH} {dir} {SHA}");
    let ran = f.ran();
    let expected = [
        format!("/bin/cat -- {requests}/req-1"),
        git(&repo, "rev-parse --verify main^{commit}"),
        probe(&repo),
        git(&repo, &format!("{NO_FILTERS} {add}")),
    ];
    assert_eq!((&ran[..4], ran.len()), (&expected[..], 5));
    let script = WRITE_MARKER_SCRIPT.replace('$', "$$");
    let write = format!("/bin/sh -c {script} sh {requests} {requests}/req-1 ");
    let written = ran[4].strip_prefix(&write).expect(&ran[4]);
    let written: Value = serde_json::from_str(written).unwrap();
    assert_eq!(written, marker_json(SHA));
}

#[tokio::test]
async fn every_command_runs_as_the_agent_in_a_sandboxed_unit_with_no_network() {
    let f = Fixture::new();
    f.reply(2, 0, &format!("{SHA}\n"));
    f.prepare("~/repo", "a$b").await.unwrap();
    let lines = f.host.lines();
    let own = "--property PrivateNetwork=yes --property RuntimeMaxSec=125 --property \
               Environment=PATH=/usr/local/bin:/usr/bin:/bin -- /";
    for (n, line) in lines.iter().enumerate() {
        let (n, home) = (n + 1, &f.home);
        let head = format!(
            "systemd-run --unit=magnet-ws-{ID}-{n} --slice=magnet_agent_{ID}.slice --uid={USER} \
             --gid={USER} --collect --quiet --wait --pipe --working-directory={home} --property "
        );
        assert!(line.starts_with(&head), "{line}");
        for prop in ["NoNewPrivileges=yes", "ProtectHome=tmpfs"] {
            assert!(line.contains(&format!("--property {prop} ")), "{line}");
        }
        assert!(line.contains(own), "{line}");
    }
    assert_eq!(lines.len(), 5);
    assert!(lines[1].ends_with(" a$$b^{commit}"), "`$` is escaped");
    let timeouts = f.host.limits().into_iter().map(|l| l.timeout.as_secs());
    assert!(timeouts.eq([120; 5]));
}

#[tokio::test]
async fn a_malformed_request_is_refused_before_anything_runs() {
    let f = Fixture::with_workspace();
    let m = &f.m;
    let long = "r".repeat(1025);
    for base_ref in ["", "-x", "a b", "a\nb", &long[..256]] {
        let made = f.prepare("~/repo", base_ref).await;
        assert!(is_invalid(&made), "{base_ref:?}");
    }
    for request in ["", "a/b", "a b", &long[..65]] {
        let made = m.prepare_workspace(AGENT, SUB, "", "", request);
        assert!(is_invalid(&made.await), "{request:?}");
    }
    let repos = "repo|/repo|~/|~/.|~//repo|~/repo/|~/a//b|~/./repo|~/repo/.|~/a/../repo|~/a b|~/a\\b|~/a:b|~/a,b|~/a\0b|~/a\tb";
    for repo in repos.split('|').chain([format!("~/{long}").as_str()]) {
        assert!(is_invalid(&f.prepare(repo, "main").await), "{repo:?}");
        assert!(is_invalid(&f.finish(repo).await), "{repo:?}");
    }
    let upper = SHA.to_uppercase();
    for base_sha in ["abc", &upper, &long[..40], &format!("{SHA}0")] {
        let ended = m.finish_workspace(AGENT, SUB, base_sha, "~/repo").await;
        assert!(is_invalid(&ended), "{base_sha:?}");
    }
    for (agent, sub) in [("nope", SUB), (AGENT, "nope")] {
        let made = m.prepare_workspace(agent, sub, "", "", "r").await;
        assert!(is_invalid(&made), "{agent} {sub}");
        let ended = m.finish_workspace(agent, sub, SHA, "").await;
        assert!(is_invalid(&ended), "{agent} {sub}");
    }
    assert_eq!(f.host.lines(), [""; 0]);
}

#[tokio::test]
async fn a_repository_that_is_not_the_agent_s_own_folder_is_refused() {
    let f = Fixture::with_workspace();
    fs::write(format!("{}/file", f.home), "x").unwrap();
    symlink(f.repo(), format!("{}/link", f.home)).unwrap();
    for repo in ["~/missing", "~/file", "~/link", "~/link/."] {
        assert!(is_invalid(&f.prepare(repo, "main").await), "{repo}");
        assert!(is_invalid(&f.finish(repo).await), "{repo}");
    }
    assert!(!f.ran().iter().any(|line| line.contains(DEVFLOW)));
}

#[tokio::test]
async fn the_devflow_exit_codes_and_a_timeout_map_to_their_errors() {
    let (cmd, status) = (DEVFLOW.to_string(), 7);
    let command_failed = DesktopError::CommandFailed { cmd, status };
    let exits = [
        (1, WorkspaceError::GitFailed),
        (2, WorkspaceError::Refused),
        (3, WorkspaceError::NoGit),
        (7, WorkspaceError::Desktop(command_failed)),
    ];
    for (status, error) in exits {
        let f = Fixture::with_workspace();
        f.reply(2, status, "");
        assert_eq!(f.prepare("~/repo", "main").await, Err(error));
        assert_eq!(f.ran().len(), 2, "nothing runs after the failure");
    }
    let f = Fixture::with_workspace();
    f.script(2, None, "");
    let timed_out = f.prepare("~/repo", "main").await;
    assert_eq!(timed_out, Err(WorkspaceError::TimedOut));
    let stop = format!("systemctl stop magnet-ws-{ID}-2.service");
    assert_eq!(f.host.lines().last(), Some(&stop));
}

#[tokio::test]
async fn a_rev_parse_answer_that_is_not_a_commit_id_is_refused() {
    let (upper, twice, padded) = (
        SHA.to_uppercase(),
        format!("{SHA}\n{SHA}\n"),
        format!(" {SHA}\n"),
    );
    for stdout in ["main\n", "", &upper, &twice, &padded] {
        let f = Fixture::with_workspace();
        f.reply(2, 0, stdout);
        assert_eq!(f.prepare("~/repo", "main").await, REFUSED);
        assert_eq!(f.ran().len(), 2, "no worktree is added: {stdout:?}");
        f.reply(3, 0, "");
        f.reply(4, 0, stdout);
        assert_eq!(f.finish("~/repo").await, Err(WorkspaceError::Refused));
        assert_eq!(f.ran().len(), 4, "nothing is removed: {stdout:?}");
    }
}

#[tokio::test]
async fn a_workspace_that_is_not_the_agent_s_own_folder_is_refused() {
    // Nothing made the folder, whatever the command's exit said.
    let f = Fixture::new();
    f.acting.inert.store(true, Ordering::SeqCst);
    f.reply(2, 0, &format!("{SHA}\n"));
    assert_eq!(f.prepare("~/repo", "main").await, REFUSED);
    assert_eq!(f.prepare("", "").await, REFUSED);
    // A planted link took the write.
    let f = Fixture::new();
    let elsewhere = format!("{}/elsewhere", f.home);
    fs::create_dir_all(format!("{elsewhere}/{SUB_LOWER}")).unwrap();
    symlink(&elsewhere, format!("{}/.sub-agents", f.home)).unwrap();
    assert_eq!(f.prepare("", "").await, REFUSED);
    assert_eq!(f.ran().len(), 2, "no marker is written");
    assert_eq!(f.finish("").await, Err(WorkspaceError::Refused));
    assert_eq!(f.ran().len(), 2, "nothing is removed");
}

#[tokio::test]
async fn finish_of_a_workspace_that_does_not_exist_removes_nothing() {
    let f = Fixture::new();
    // The one command asks for the branch, which is not there either (unit 1 fails).
    assert_eq!(f.finish("~/repo").await, GONE);
    let asked = git(
        &f.repo(),
        &format!("rev-parse --verify {BRANCH_REF}^{{commit}}"),
    );
    assert_eq!(f.ran(), std::slice::from_ref(&asked));
    assert_eq!(f.finish("").await, GONE);
    fs::remove_dir_all(&f.home).unwrap();
    assert_eq!(f.finish("").await, GONE);
    assert!(is_invalid(&f.prepare("", "").await), "no home");
    assert_eq!(f.ran(), [asked], "nothing more ran");
}

#[tokio::test]
async fn without_a_repository_prepare_makes_a_plain_folder_as_the_agent() {
    let f = Fixture::new();
    assert_eq!(f.prepare("", "").await, Ok(made("folder", "", "")));
    let ran = f.ran();
    let install = format!("/usr/bin/install -d -m 0700 -- {}", f.dir());
    assert_eq!((ran.len(), &ran[1]), (3, &install));
    assert!(ran[2].starts_with("/bin/sh -c "), "{}", ran[2]);
    let f = Fixture::with_workspace();
    f.reply(2, 1, "");
    let failed = f.prepare("", "").await;
    assert!(matches!(failed, Err(WorkspaceError::Desktop(_))));
}

#[tokio::test]
async fn finish_removes_an_empty_folder_and_keeps_one_that_holds_anything() {
    let f = Fixture::with_workspace();
    assert_eq!(f.finish("").await, GONE);
    assert_eq!(f.ran(), [format!("/bin/rmdir -- {}", f.dir())]);
    assert!(!fs::exists(f.dir()).unwrap());
    let f = Fixture::with_workspace();
    fs::write(format!("{}/notes", f.dir()), "x").unwrap();
    assert_eq!(f.finish("").await, Ok(kept("")));
    assert!(fs::exists(f.dir()).unwrap());
}
