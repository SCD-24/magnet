//! Tests of `RepoFacts`: which commands run as the agent and which as the verify user, on what,
//! and how their answers are read. A scripted host answers; nothing runs.

use std::collections::HashMap;
use std::fs;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{RepoFactsRequest, RepoFactsResponse};

use super::super::super::session::{DesktopConfig, DesktopManager};
use super::super::super::session_tests::{AGENT, USER};
use super::super::super::verify::units::VERIFY_USER;
use super::super::{WorkspaceError, Ws, DEVFLOW};
use crate::host::{keep, Cmd, Host, HostError, Limited, LimitedReply, Limits, Output};

pub(super) const ID: &str = "01arz3ndektsv4rrffq69g5faw";
const SHA: &str = "0123456789abcdef0123456789abcdef01234567";
const BASE: &str = "1111111111111111111111111111111111111111";
const REMOTE: &str = "2222222222222222222222222222222222222222";
const MERGE_BASE: &str = "3333333333333333333333333333333333333333";
const A1: &str = "4444444444444444444444444444444444444444";
const A2: &str = "5555555555555555555555555555555555555555";
const ORIGIN: &str = "ssh://example.invalid/repo.git";
const CHANGES: &str = r#"{"changes":[]}"#;
const SECRETS: &str = r#"{"secrets":[]}"#;
const GRAFTS: WorkspaceError = WorkspaceError::Limit("repo_grafts");

/// Answers each bounded command by the longest key found anywhere in its line (exit 0 and
/// nothing printed when none is); every other command succeeds. Records every command.
#[derive(Default)]
pub(super) struct ScriptHost {
    pub(super) calls: Mutex<Vec<Cmd>>,
    answers: Mutex<HashMap<String, LimitedReply>>,
}

#[async_trait]
impl Host for ScriptHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        self.calls.lock().unwrap().push(cmd.clone());
        let (status, stdout) = (0, String::new());
        Ok(Output { status, stdout })
    }

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        self.calls.lock().unwrap().push(cmd.clone());
        let line = cmd.line();
        let answers = self.answers.lock().unwrap();
        let found = answers
            .iter()
            .filter(|(key, _)| line.contains(key.as_str()));
        let reply = found
            .max_by_key(|(key, _)| key.len())
            .map(|(_, r)| r.clone());
        let reply = reply.unwrap_or_default();
        let (stdout, stdout_truncated) = keep(&reply.stdout, limits.max_stdout);
        Ok(Limited {
            status: Some(reply.status),
            stdout,
            stderr: Vec::new(),
            stdout_truncated,
            stderr_truncated: false,
            timed_out: false,
        })
    }

    fn exists(&self, _path: &str) -> bool {
        false
    }
}

/// A manager over a temp home root where the agent's home holds the repository `repo`, with
/// every read and query answered as a clean repository would.
pub(super) struct Fixture {
    pub(super) host: Arc<ScriptHost>,
    pub(super) m: DesktopManager,
    pub(super) home_root: String,
    _root: tempfile::TempDir,
}

impl Fixture {
    pub(super) fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let home_root = root.path().to_str().unwrap().to_string();
        fs::create_dir_all(format!("{home_root}/{USER}/repo")).unwrap();
        let host = Arc::new(ScriptHost::default());
        let cfg = DesktopConfig {
            run_root: format!("{home_root}/.run"),
            home_root: home_root.clone(),
            ..DesktopConfig::default()
        };
        let m = DesktopManager::new(host.clone(), cfg);
        let f = Self {
            host,
            m,
            home_root,
            _root: root,
        };
        f.answer("refs/heads/main^{commit}", 0, &format!("{SHA}\n"));
        f.answer("HEAD^{commit}", 0, &format!("{SHA}\n"));
        f.answer("--is-shallow-repository", 0, "false\n");
        f.answer("--git-path info/grafts", 0, ".git/info/grafts\n");
        f.answer(
            "refs/remotes/origin/main^{commit}",
            0,
            &format!("{REMOTE}\n"),
        );
        f.answer("remote.origin.url", 0, &format!("{ORIGIN}\n"));
        f.answer(" merge-base ", 0, &format!("{MERGE_BASE}\n"));
        f.answer(" changes ", 0, CHANGES);
        f.answer(" secrets ", 0, SECRETS);
        f
    }

    pub(super) fn answer(&self, key: &str, status: i32, stdout: &str) {
        let reply = LimitedReply {
            status,
            stdout: stdout.as_bytes().to_vec(),
            ..LimitedReply::default()
        };
        self.host.answers.lock().unwrap().insert(key.into(), reply);
    }

    fn repo(&self) -> String {
        format!("{}/{USER}/repo", self.home_root)
    }

    pub(super) async fn facts(&self, req: &RepoFactsRequest) -> Ws<RepoFactsResponse> {
        self.m.repo_facts(req).await
    }

    pub(super) fn calls(&self) -> Vec<Cmd> {
        self.host.calls.lock().unwrap().clone()
    }

    /// The units run as `user`.
    pub(super) fn units_of(&self, user: &str) -> Vec<Cmd> {
        let uid = format!("--uid={user}");
        let calls = self.calls().into_iter();
        calls.filter(|c| c.args.contains(&uid)).collect()
    }

    /// What each unit of the agent ran, as one line.
    fn agent_lines(&self) -> Vec<String> {
        self.units_of(USER)
            .iter()
            .map(|c| argv(c).join(" "))
            .collect()
    }

    /// The stage unit of `step`.
    pub(super) fn stage_unit(&self, step: &str) -> Option<Cmd> {
        let name = format!("-{step}");
        let named = |c: &Cmd| c.args.first().is_some_and(|u| u.ends_with(&name));
        self.units_of(VERIFY_USER).into_iter().find(named)
    }
}

/// What a unit executes: everything after `--`.
pub(super) fn argv(cmd: &Cmd) -> Vec<String> {
    let end = cmd.args.iter().position(|a| a == "--").unwrap();
    cmd.args[end + 1..].to_vec()
}

/// One change that spoils a request.
type Change = Box<dyn Fn(&mut RepoFactsRequest)>;

/// A request for every fact, with two ancestors.
pub(super) fn request() -> RepoFactsRequest {
    RepoFactsRequest {
        agent_id: AGENT.into(),
        repo_path: "~/repo".into(),
        branch: "main".into(),
        base_sha: BASE.into(),
        base_ref: "main".into(),
        want_changes: true,
        want_secrets: true,
        ancestor_shas: vec![A1.into(), A2.into()],
    }
}

/// The reads of step one in `repo`: the head `head`, then the remote base when `remote`.
fn reads(repo: &str, head: &str, remote: bool) -> Vec<String> {
    let head = format!("rev-parse --verify --quiet {head}^{{commit}}");
    let shallow = "rev-parse --is-shallow-repository";
    let mut args = vec![head.as_str(), shallow, "rev-parse --git-path info/grafts"];
    if remote {
        args.push("rev-parse --verify --quiet refs/remotes/origin/main^{commit}");
    }
    args.push("config --get remote.origin.url");
    let line = |a: &&str| format!("{DEVFLOW} --repo {repo} git -- {a}");
    args.iter().map(line).collect()
}

#[tokio::test]
async fn the_reads_run_as_the_agent_and_the_rest_is_computed_on_the_stage() {
    let f = Fixture::new();
    let facts = f.facts(&request()).await.unwrap();
    let want = RepoFactsResponse {
        head_sha: SHA.into(),
        base_is_ancestor: true,
        remote_base_sha: REMOTE.into(),
        base_on_remote_base: true,
        changes_base_sha: MERGE_BASE.into(),
        changes_json: CHANGES.into(),
        changes_exit: 0,
        secrets_json: SECRETS.into(),
        secrets_exit: 0,
        origin_url: ORIGIN.into(),
        ancestors: vec![true, true],
    };
    assert_eq!(facts, want);
    let repo = f.repo();
    let reads = reads(&repo, "refs/heads/main", true);
    assert_eq!(f.agent_lines(), reads);
    assert!(f.agent_lines().iter().all(|l| !l.contains('~')));
    let stage = f.units_of(VERIFY_USER);
    let units = f.calls().into_iter().filter(|c| c.program == "systemd-run");
    assert_eq!(stage.len() + reads.len(), units.count());
    let fetch = f.stage_unit("fetch").unwrap();
    for unit in stage.iter().filter(|c| c.args[0] != fetch.args[0]) {
        assert!(unit.args.iter().all(|a| !a.contains(&repo)), "{unit:?}");
    }
    // base_on_remote_base asks whether base_sha is an ancestor of remote_base_sha, not the reverse.
    let asked = &argv_of(&f, "remote")[2..];
    assert_eq!(asked, ["merge-base", "--is-ancestor", BASE, REMOTE]);
}

#[tokio::test]
async fn the_fetch_takes_full_history_without_replace_refs_and_names_the_repo_only_in_its_url() {
    let f = Fixture::new();
    f.facts(&request()).await.unwrap();
    let (fetch, repo) = (f.stage_unit("fetch").unwrap(), f.repo());
    assert!(fetch.args.iter().all(|a| !a.contains("--depth")));
    let no_replace = "Environment=GIT_NO_REPLACE_OBJECTS=1".to_string();
    assert!(fetch.args.contains(&no_replace));
    let naming: Vec<&String> = fetch.args.iter().filter(|a| a.contains(&repo)).collect();
    let bind = format!("BindReadOnlyPaths={repo}");
    assert_eq!(naming, [&bind, &format!("file://{repo}")]);
    let argv = argv(&fetch);
    assert_eq!(&argv[argv.len() - 5..], [SHA, BASE, REMOTE, A1, A2]);
    let changes = argv_of(&f, "changes");
    let stage = format!("{}/stage.git", run_dir(&f));
    let range = format!("{MERGE_BASE}..{SHA}");
    let want = [DEVFLOW, "--repo", &stage, "changes", &range, "--machine"];
    assert_eq!(changes, want);
}

fn argv_of(f: &Fixture, step: &str) -> Vec<String> {
    argv(&f.stage_unit(step).unwrap())
}

/// The run folder of the one facts run, from its removal.
pub(super) fn run_dir(f: &Fixture) -> String {
    let rm = f.calls().into_iter().find(|c| c.program == "rm").unwrap();
    rm.args.last().unwrap().clone()
}

#[tokio::test]
async fn a_shallow_repository_and_a_grafts_file_are_refused_before_any_fetch() {
    let f = Fixture::new();
    f.answer("--is-shallow-repository", 0, "true\n");
    assert_eq!(f.facts(&request()).await, Err(GRAFTS));
    assert_eq!(f.units_of(VERIFY_USER).len(), 0);
    let f = Fixture::new();
    fs::create_dir_all(format!("{}/.git/info", f.repo())).unwrap();
    fs::write(format!("{}/.git/info/grafts", f.repo()), "x\n").unwrap();
    assert_eq!(f.facts(&request()).await, Err(GRAFTS));
    assert_eq!(f.units_of(VERIFY_USER).len(), 0);
}

#[tokio::test]
async fn an_empty_branch_asks_for_head_and_with_no_base_only_the_head_is_read_and_fetched() {
    let f = Fixture::new();
    let req = RepoFactsRequest {
        branch: String::new(),
        base_sha: String::new(),
        base_ref: String::new(),
        ancestor_shas: Vec::new(),
        ..request()
    };
    let facts = f.facts(&req).await.unwrap();
    assert_eq!(facts.head_sha, SHA);
    assert_eq!(f.agent_lines(), reads(&f.repo(), "HEAD", false));
    assert_eq!(argv_of(&f, "fetch").last().unwrap(), SHA);
    assert!(!facts.base_is_ancestor && facts.changes_base_sha.is_empty());
    assert_eq!((facts.changes_json.as_str(), facts.changes_exit), ("", -1));
    assert!(f.stage_unit("merge-base").is_none() && f.stage_unit("changes").is_none());
}

#[tokio::test]
async fn ancestors_come_back_in_request_order_and_false_when_not_fetched() {
    let f = Fixture::new();
    // The combined fetch fails, then the fetch of A1 (the fourth commit) alone.
    f.answer("-fetch --slice", 1, "");
    f.answer("-fetch-3 --slice", 1, "");
    let facts = f.facts(&request()).await.unwrap();
    assert_eq!(facts.ancestors, [false, true]);
    assert!(f.stage_unit("ancestor-0").is_none());
    assert_eq!(argv_of(&f, "fetch-head").last().unwrap(), SHA);
    assert_eq!(argv_of(&f, "fetch-4").last().unwrap(), A2);
}

#[tokio::test]
async fn without_a_remote_base_the_changes_are_against_base_sha() {
    let f = Fixture::new();
    let mut req = request();
    req.base_ref.clear();
    let facts = f.facts(&req).await.unwrap();
    assert_eq!(facts.changes_base_sha, BASE);
    assert!(!facts.base_on_remote_base && f.stage_unit("merge-base").is_none());
    assert_eq!(argv_of(&f, "secrets")[4], format!("{BASE}..{SHA}"));
}

#[tokio::test]
async fn an_origin_url_with_a_newline_or_of_3000_bytes_is_dropped() {
    for url in ["ssh://a\nb\n".to_string(), "u".repeat(3000)] {
        let f = Fixture::new();
        f.answer("remote.origin.url", 0, &url);
        assert_eq!(f.facts(&request()).await.unwrap().origin_url, "");
    }
}

#[tokio::test]
async fn each_bad_field_is_refused_before_any_unit_runs() {
    let shas = |n: usize| vec![A1.to_string(); n];
    let bad: Vec<Change> = vec![
        Box::new(|r| r.agent_id = "nope".into()),
        Box::new(|r| r.repo_path = "repo".into()),
        Box::new(|r| r.repo_path = "~/../repo".into()),
        Box::new(|r| r.repo_path = "~/re%2fpo".into()),
        Box::new(|r| r.branch = "-main".into()),
        Box::new(|r| r.branch = "a..b".into()),
        Box::new(|r| r.branch = "a//b".into()),
        Box::new(|r| r.branch = "main/".into()),
        Box::new(|r| r.branch = "main.lock".into()),
        Box::new(|r| r.branch = "m".repeat(201)),
        Box::new(|r| r.base_ref = "ma in".into()),
        Box::new(|r| r.base_sha = "abc".into()),
        Box::new(|r| r.base_sha = BASE.to_uppercase().replace('1', "A")),
        Box::new(move |r| r.ancestor_shas = shas(65)),
        Box::new(|r| r.ancestor_shas = vec!["xyz".into()]),
    ];
    for (i, change) in bad.iter().enumerate() {
        let f = Fixture::new();
        let mut req = request();
        change(&mut req);
        let refused = f.facts(&req).await;
        assert!(matches!(refused, Err(WorkspaceError::Invalid(_))), "{i}");
        assert_eq!(f.calls().len(), 0, "{i}");
    }
    let f = Fixture::new();
    let mut req = request();
    req.branch = "m".repeat(200);
    f.answer("^{commit}", 0, &format!("{SHA}\n"));
    assert!(f.facts(&req).await.is_ok());
}

#[tokio::test]
async fn an_answer_over_the_cap_is_dropped_with_exit_minus_one() {
    let f = Fixture::new();
    f.answer(" changes ", 0, &"x".repeat(300_000));
    let facts = f.facts(&request()).await.unwrap();
    assert_eq!((facts.changes_json.as_str(), facts.changes_exit), ("", -1));
    let secrets = (facts.secrets_json.as_str(), facts.secrets_exit);
    assert_eq!(secrets, (SECRETS, 0));
}

#[tokio::test]
async fn a_missing_repository_a_head_that_is_not_a_commit_id_and_no_git_each_fail() {
    let f = Fixture::new();
    let mut req = request();
    req.repo_path = "~/missing".into();
    assert_eq!(f.facts(&req).await, Err(WorkspaceError::Refused));
    assert_eq!(f.calls().len(), 0);
    let f = Fixture::new();
    f.answer("refs/heads/main^{commit}", 0, "main\n");
    assert_eq!(f.facts(&request()).await, Err(WorkspaceError::GitFailed));
    let f = Fixture::new();
    f.answer("refs/heads/main^{commit}", 3, "");
    assert_eq!(f.facts(&request()).await, Err(WorkspaceError::NoGit));
    assert_eq!(f.units_of(VERIFY_USER).len(), 0);
}

#[tokio::test]
async fn the_stage_is_removed_after_a_failure() {
    let f = Fixture::new();
    f.answer("-fetch --slice", 1, "");
    f.answer("-fetch-head --slice", 1, "");
    assert_eq!(f.facts(&request()).await, Err(WorkspaceError::GitFailed));
    let runs = format!("{}/.magnet-verify/{ID}/runs/", f.home_root);
    let rm = f.calls().pop().unwrap();
    assert_eq!(rm.program, "rm");
    let dir = rm.args.last().unwrap();
    let ulid = dir.strip_prefix(&runs).unwrap();
    assert_eq!(ulid.len(), 26, "{dir}");
    assert!(f.stage_unit("base").is_none());
}
