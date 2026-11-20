//! Proofs on the built image that a checked verify run (`StartCheckedVerify`) binds each command
//! to the script the user approved: it resolves and reports a script without running it, runs
//! only the approved text, reads a report without following a link, keeps the sandbox's network
//! rules and keeps the home and build cache of one run away from the next. The check that runs
//! is the script file `scripts/test.sh` (`sh scripts/test.sh`), which writes `report.txt` and
//! exits 0; the other commands and files only serve the case that needs them. The helpers here
//! are shared with `verify_repo_facts.rs`.

use std::time::Duration;

use guard_proto::vmdaemon::v1::{
    GetVerifyRequest, GetVerifyResponse, StartVerifyRequest, VerifyCheck, VerifyCheckResult,
    VerifyCommand, VerifyState,
};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use super::workspaces::{plain, Agent, REPO};
use super::*;

/// The check that runs, as the run names it.
const CMD: &str = "sh scripts/test.sh";
/// The script file the check runs.
const SCRIPT: &str = "scripts/test.sh";
/// The report file the script writes, relative to the tree.
const REPORT: &str = "report.txt";
/// The setup command, for the cases that have a setup.
const SETUP_CMD: &str = "sh scripts/setup.sh";
/// The setup's script file.
const SETUP: &str = "scripts/setup.sh";
/// The cache key of every run.
const CACHE_KEY: &str = "imgtest";
/// Time limit of every command, in seconds.
const LIMIT_S: u32 = 60;
/// Polls (500 ms apart) a run gets to finish: the daemon's own limits end a run before this.
const POLLS: u32 = 360;
/// The daemon runs one verify run at a time and queues 8: the cases of this file take turns, so
/// none of them is refused for a full queue.
static ONE_RUN: Mutex<()> = Mutex::const_new(());

/// The text of a script that writes `tag` to the report.
fn script(tag: &str) -> String {
    format!("echo {tag} > {REPORT}\n")
}

/// The sha256 of `text`, in lowercase hex.
fn sha256(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// A check `id` of `command`, bound to `expected` and reading `REPORT`.
fn check(id: &str, command: &str, expected: &str) -> VerifyCheck {
    VerifyCheck {
        id: id.into(),
        command: command.into(),
        timeout_s: LIMIT_S,
        expected_script_sha256: expected.into(),
        report_path: REPORT.into(),
    }
}

/// A `StartCheckedVerify` request for `checks` at `commit` of `~/repo`, with a fresh run id.
fn request(a: &Agent, commit: &str, checks: Vec<VerifyCheck>) -> StartVerifyRequest {
    StartVerifyRequest {
        agent_id: a.id.clone(),
        run_id: new_agent(),
        repo_path: REPO.into(),
        commit_sha: commit.into(),
        checks,
        cache_key: CACHE_KEY.into(),
        ..StartVerifyRequest::default()
    }
}

/// `request` for the one check of `CMD`.
fn one(a: &Agent, commit: &str, expected: &str) -> StartVerifyRequest {
    request(a, commit, vec![check("t", CMD, expected)])
}

/// The report bytes of a check, as text.
fn report(result: &VerifyCheckResult) -> String {
    String::from_utf8_lossy(&result.report).into_owned()
}

/// An agent whose `~/repo` has `scripts/test.sh` (writing `v1`) in its head; the agent and the
/// head. Prints a skip reason and gives `None` when the suite is not enabled.
async fn start() -> Option<(Agent, String)> {
    let a = plain().await?;
    a.sh("mkdir -p repo/scripts")
        .must("make the scripts folder");
    let head = a.commit("repo", SCRIPT, &script("v1"));
    Some((a, head))
}

/// Removes what the agent's runs left in the VM (its caches) and stops its desktop.
pub(super) async fn end(a: Agent) {
    let caches = format!("rm -rf /home/.magnet-verify/{}", a.id.to_ascii_lowercase());
    sh(&a.vm, &caches).must("remove the verify caches");
    a.end().await;
}

/// Why a start did not happen, when it is a reason to skip; any other refusal is a failure.
fn skip_reason(refused: &Status) {
    match (refused.code(), refused.message()) {
        (Code::Unimplemented, _) => eprintln!("skipped: the image has no StartCheckedVerify"),
        (Code::FailedPrecondition, "verify_setup_needs_vsock") => {
            eprintln!("skipped: a setup needs the vsock transport, and this VM runs over tcp");
        }
        _ => panic!("StartCheckedVerify was refused: {refused}"),
    }
}

/// The final answer of the run `id`; waits a bounded time.
async fn finished(a: &Agent, id: &str) -> GetVerifyResponse {
    for _ in 0..POLLS {
        let got = a
            .rt()
            .await
            .get_verify(GetVerifyRequest { run_id: id.into() })
            .await;
        let got = got
            .unwrap_or_else(|e| panic!("GetVerify failed: {e}"))
            .into_inner();
        if got.state() == VerifyState::Done {
            return got;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    panic!("the verify run {id} did not finish");
}

/// Starts the run `req` names, waits for its final answer and removes its status folder; `None`
/// (after a skip reason) when the image cannot start it.
async fn run(a: &Agent, req: StartVerifyRequest) -> Option<GetVerifyResponse> {
    let _turn = ONE_RUN.lock().await;
    let id = req.run_id.clone();
    let started = a.rt().await.start_checked_verify(req).await;
    let done = match started {
        Ok(_) => Some(finished(a, &id).await),
        Err(refused) => {
            skip_reason(&refused);
            None
        }
    };
    let status = format!("rm -rf /var/lib/magnet/verify/{}", id.to_ascii_lowercase());
    sh(&a.vm, &status).must("remove the status folder");
    done
}

/// [`run`] of a run that must end without an `error`.
async fn run_clean(a: &Agent, req: StartVerifyRequest) -> Option<GetVerifyResponse> {
    let done = run(a, req).await?;
    assert_eq!(done.error, "", "the run failed: {done:?}");
    Some(done)
}

/// Skips the case (after [`run`] printed why) and cleans up.
macro_rules! or_skip {
    ($a:ident, $done:ident, $run:expr) => {
        let Some($done) = $run else {
            end($a).await;
            return;
        };
    };
}

/// `resolve_only` reports the script and its hash and runs nothing: no report comes back.
#[tokio::test]
async fn resolve_only_reports_the_script_and_executes_nothing() {
    let Some((a, head)) = start().await else {
        return;
    };
    let mut req = one(&a, &head, "");
    req.resolve_only = true;
    or_skip!(a, done, run_clean(&a, req).await);
    let r = &done.results[0];
    assert_eq!(
        (r.script_text.as_str(), r.script_sha256.as_str()),
        (&*script("v1"), &*sha256(&script("v1")))
    );
    assert!(!r.ran && !r.script_changed, "{r:?}");
    assert!(r.report.is_empty(), "a report appeared: {}", report(r));
    end(a).await;
}

/// A run bound to the resolved hash runs the check: exit 0 and the report comes back.
#[tokio::test]
async fn a_run_with_the_approved_hash_runs_the_check_and_returns_its_report() {
    let Some((a, head)) = start().await else {
        return;
    };
    or_skip!(
        a,
        done,
        run_clean(&a, one(&a, &head, &sha256(&script("v1")))).await
    );
    let r = &done.results[0];
    assert!(r.ran && !r.script_changed && r.exit_code == 0, "{r:?}");
    assert_eq!(r.script_sha256, sha256(&script("v1")));
    assert_eq!(report(r), "v1\n");
    end(a).await;
}

/// After the script changes in a second commit, a run there with the old hash does not run the
/// check and reports the new text.
#[tokio::test]
async fn a_changed_script_is_reported_and_not_run() {
    let Some((a, _first)) = start().await else {
        return;
    };
    let second = a.commit("repo", SCRIPT, &script("v2"));
    let old = sha256(&script("v1"));
    or_skip!(a, done, run_clean(&a, one(&a, &second, &old)).await);
    let r = &done.results[0];
    assert!(r.script_changed && !r.ran, "{r:?}");
    assert_eq!(r.script_text, script("v2"));
    assert_eq!(r.script_sha256, sha256(&script("v2")));
    assert!(r.report.is_empty(), "the check ran: {}", report(r));
    end(a).await;
}

/// A report path the check made a link to `/etc/hostname` returns no bytes.
#[tokio::test]
async fn a_report_that_is_a_symlink_returns_no_bytes() {
    let Some((a, _first)) = start().await else {
        return;
    };
    let linking = format!("ln -sf /etc/hostname {REPORT}\n");
    let head = a.commit("repo", SCRIPT, &linking);
    or_skip!(
        a,
        done,
        run_clean(&a, one(&a, &head, &sha256(&linking))).await
    );
    let r = &done.results[0];
    assert!(r.ran && r.exit_code == 0, "the check did not run: {r:?}");
    assert!(r.report.is_empty(), "the link was followed: {}", report(r));
    end(a).await;
}

/// Whether root in the VM can open a stream socket of `family` (a name in python's `socket`).
fn can_open(vm: &Vm, family: &str) -> bool {
    let open =
        format!("python3 -c 'import socket; socket.socket(socket.{family}, socket.SOCK_STREAM)'");
    sh(vm, &open).ok()
}

/// The text of a script that opens an `AF_UNIX` socket (which the sandbox allows), then one of
/// `family`; no single quote, as `Agent::write` quotes the text with them.
fn socket_script(family: &str) -> String {
    format!(
        "import socket\nsocket.socket(socket.AF_UNIX).close()\nprint(\"unix-ok\", flush=True)\n\
         socket.socket(socket.{family}, socket.SOCK_STREAM)\n"
    )
}

/// A check `id` that runs the script file `scripts/<id>.py` of `text`, bound to its hash.
fn open_socket(id: &str, text: &str) -> VerifyCheck {
    check(id, &format!("python3 scripts/{id}.py"), &sha256(text))
}

/// A check cannot open an `AF_VSOCK` or an `AF_INET` socket; an `AF_UNIX` one still opens. Each
/// family is its own check of the one run, with its own script file in the commit.
#[tokio::test]
async fn a_check_cannot_open_a_vsock_or_an_inet_socket() {
    let Some((a, _first)) = start().await else {
        return;
    };
    let mut checks = Vec::new();
    for (id, family) in [("vsock", "AF_VSOCK"), ("inet", "AF_INET")] {
        if can_open(&a.vm, family) {
            let text = socket_script(family);
            a.write(&format!("repo/scripts/{id}.py"), &text);
            checks.push(open_socket(id, &text));
        } else {
            eprintln!("skipped: no process in the VM can open an {family} socket");
        }
    }
    if checks.is_empty() {
        return end(a).await;
    }
    let head = a.commit("repo", "scripts/sockets.txt", "the socket scripts");
    let wanted = checks.len();
    or_skip!(a, done, run_clean(&a, request(&a, &head, checks)).await);
    assert_eq!(done.results.len(), wanted, "{done:?}");
    for r in &done.results {
        assert!(
            !r.script_changed,
            "{}: the script did not resolve: {r:?}",
            r.id
        );
        assert!(
            r.ran && r.exit_code != 0,
            "{}: the socket opened: {r:?}",
            r.id
        );
        assert!(
            r.output_tail.contains("unix-ok"),
            "{}: {}",
            r.id,
            r.output_tail
        );
    }
    end(a).await;
}

/// A request with a setup `SETUP_CMD` bound to `setup_hash` and the check of `CMD` bound to
/// `expected`.
fn with_setup(a: &Agent, head: &str, setup_hash: &str, expected: &str) -> StartVerifyRequest {
    let mut req = one(a, head, expected);
    req.setup = Some(VerifyCommand {
        command: SETUP_CMD.into(),
        timeout_s: LIMIT_S,
        expected_script_sha256: setup_hash.into(),
    });
    req
}

/// A setup whose script is not the approved one runs nothing, and the run's error says so.
#[tokio::test]
async fn a_setup_whose_script_changed_runs_nothing() {
    let Some((a, _first)) = start().await else {
        return;
    };
    let text = "echo setup > setup.txt\n";
    let head = a.commit("repo", SETUP, text);
    let req = with_setup(
        &a,
        &head,
        &sha256("echo old > setup.txt\n"),
        &sha256(&script("v1")),
    );
    or_skip!(a, done, run(&a, req).await);
    assert_eq!(done.error, "setup_script_changed", "{done:?}");
    let setup = done.setup.as_ref().expect("the setup has a result");
    assert!(setup.script_changed && !setup.ran, "{setup:?}");
    assert_eq!(setup.script_text, text);
    assert!(!done.results[0].ran, "a check ran: {:?}", done.results[0]);
    end(a).await;
}

/// A setup that rewrites the tracked test script cannot change what the check runs: the check
/// runs the script of the commit, or is reported as changed, never the rewritten one.
#[tokio::test]
async fn a_setup_that_rewrites_the_test_script_never_changes_what_runs() {
    let Some((a, _first)) = start().await else {
        return;
    };
    let rewrite = format!("echo \"echo rewritten > {REPORT}\" > {SCRIPT}\n");
    let head = a.commit("repo", SETUP, &rewrite);
    let req = with_setup(&a, &head, &sha256(&rewrite), &sha256(&script("v1")));
    or_skip!(a, done, run(&a, req).await);
    let setup = done.setup.as_ref().expect("the setup has a result");
    assert!(setup.ran && setup.exit_code == 0, "{setup:?}");
    let r = &done.results[0];
    assert!(
        !report(r).contains("rewritten"),
        "the rewritten script ran: {r:?}"
    );
    assert!(r.script_changed || (r.ran && report(r) == "v1\n"), "{r:?}");
    end(a).await;
}

/// The script that reports whether the home and the build cache already hold a file an earlier
/// run wrote, then writes both (the build cache's `target` folder is made, as a build would).
const PROBE: &str = "{ test -e \"$HOME/h.txt\" && echo home=1 || echo home=0; \
    test -e \"$CARGO_TARGET_DIR/b.txt\" && echo build=1 || echo build=0; } > report.txt\n\
    mkdir -p \"$CARGO_TARGET_DIR\" && touch \"$HOME/h.txt\" \"$CARGO_TARGET_DIR/b.txt\"\n";

/// A file a run writes into `HOME` is gone in the next run of the same commit, and one written
/// into the build cache of a commit is not there in a run of another commit.
#[tokio::test]
async fn a_runs_home_and_another_commits_build_cache_are_not_shared() {
    let Some((a, _first)) = start().await else {
        return;
    };
    let (first, hash) = (a.commit("repo", SCRIPT, PROBE), sha256(PROBE));
    let second = a.commit("repo", "other.txt", "other");
    let mut seen = Vec::new();
    for commit in [&first, &first, &second] {
        or_skip!(a, done, run_clean(&a, one(&a, commit, &hash)).await);
        assert!(done.results[0].ran, "{:?}", done.results[0]);
        seen.push(report(&done.results[0]));
    }
    assert_eq!(seen[0], "home=0\nbuild=0\n", "the first run");
    assert_eq!(
        seen[1], "home=0\nbuild=1\n",
        "the same commit keeps its build cache only"
    );
    assert_eq!(
        seen[2], "home=0\nbuild=0\n",
        "another commit read a build cache"
    );
    end(a).await;
}
