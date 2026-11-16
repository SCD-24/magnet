//! Tests of the home file inputs: the command the daemon runs, the hold rules and the agent check
//! (with the fake host), and the embedded helper itself, run with python3 against a temp home
//! when python3 is on `PATH` (skipped otherwise).

use std::fs;
use std::io::Write;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::home_files::{HOME_FILES_PATH, HOME_FILES_SCRIPT, HOME_FILES_TIMEOUT};
use super::session_tests::{manager, strings, AGENT, USER};
use super::CONTENT_TYPE_JSON;
use crate::error::DesktopError;
use crate::host::{Cmd, FakeHost};

const ANSWER: &str = r#"{"deleted":true}"#;
const READS: [(&str, &[&str]); 4] = [
    ("home_read", &["a.txt", "", ""]),
    ("home_list", &["a/", ""]),
    ("home_grep", &["a", "x", "", ""]),
    ("home_glob", &["a", "*", ""]),
];
const CHANGES: [(&str, &[&str]); 3] = [
    ("home_write", &["a.txt", "x", "", ""]),
    ("home_edit", &["a.txt", "[]", ""]),
    ("home_delete", &["a.txt", ""]),
];

/// A host where the agent's home is owned by uid 20001 and the helper answers [`ANSWER`].
fn home_host() -> Arc<FakeHost> {
    let host = Arc::new(FakeHost::new());
    host.reply("stat -c %u", 0, "20001\n");
    host.reply("setpriv", 0, ANSWER);
    host
}

fn helper_runs(host: &FakeHost) -> Vec<Cmd> {
    let calls = host.calls().into_iter();
    calls.filter(|c| c.program == "setpriv").collect()
}

#[tokio::test]
async fn a_home_kind_runs_the_helper_as_the_agent_with_no_display_and_the_request_on_stdin() {
    let host = home_host();
    let m = manager(&host);
    let args = strings(&["repos/a.txt", ""]);
    let out = m.agent_input(AGENT, 0, "home_delete", &args).await.unwrap();
    assert_eq!(
        (out.result.as_slice(), out.content_type),
        (ANSWER.as_bytes(), CONTENT_TYPE_JSON)
    );
    let words = |s: &str| s.split(' ').map(String::from).collect::<Vec<_>>();
    let mut expected = words("--reuid=20001 --regid=20001 --clear-groups --no-new-privs -- env -i");
    expected.extend([
        format!("HOME={}", m.home(USER)),
        format!("PATH={HOME_FILES_PATH}"),
    ]);
    let limit = HOME_FILES_TIMEOUT.as_secs();
    expected.extend(words(&format!("timeout -s KILL {limit} python3 -I -c")));
    expected.push(HOME_FILES_SCRIPT.into());
    let runs = helper_runs(&host);
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].args, expected);
    let stdin: Value = serde_json::from_str(runs[0].stdin.as_deref().unwrap()).unwrap();
    let request = json!({"kind": "home_delete", "args": ["repos/a.txt", ""]});
    assert_eq!(stdin, request);
    assert_eq!(host.lines().len(), 2, "only the owner check and the helper");
}

#[tokio::test]
async fn while_the_user_holds_control_only_home_reads_run() {
    let host = home_host();
    let m = manager(&host);
    m.set_control(AGENT, true).unwrap();
    for (kind, args) in CHANGES {
        let held = m.agent_input(AGENT, 3, kind, &strings(args)).await;
        assert_eq!(held, Err(DesktopError::ControlHeldByUser), "{kind}");
    }
    assert_eq!(helper_runs(&host), [] as [Cmd; 0]);
    for (kind, args) in READS {
        let out = m.agent_input(AGENT, 3, kind, &strings(args)).await;
        assert!(out.is_ok(), "{kind}: {out:?}");
    }
    assert_eq!(helper_runs(&host).len(), READS.len());
    m.set_control(AGENT, false).unwrap();
    for (kind, args) in CHANGES {
        let out = m.agent_input(AGENT, 3, kind, &strings(args)).await;
        assert!(out.is_ok(), "{kind}: {out:?}");
    }
}

#[tokio::test]
async fn an_unknown_agent_or_malformed_arguments_are_refused_before_the_helper_runs() {
    let host = home_host();
    let m = manager(&host);
    let read = strings(&["a.txt", "", ""]);
    let bad_id = m.agent_input("nope", 3, "home_read", &read).await;
    assert!(matches!(bad_id, Err(DesktopError::InvalidArgument(_))));
    for args in [
        &["a.txt", ""][..],
        &["../a", "", ""],
        &["/etc/passwd", "", ""],
        &["a\\b", "", ""],
    ] {
        let out = m.agent_input(AGENT, 3, "home_read", &strings(args)).await;
        assert!(
            matches!(out, Err(DesktopError::InvalidArgument(_))),
            "{args:?}"
        );
    }
    host.reply("stat -c %u", 0, "0\n");
    let root = m.agent_input(AGENT, 3, "home_read", &read).await;
    assert!(matches!(root, Err(DesktopError::Policy(_))), "{root:?}");
    host.reply("stat -c %u", 1, "");
    let no_home = m.agent_input(AGENT, 3, "home_read", &read).await;
    assert!(matches!(no_home, Err(DesktopError::InvalidArgument(_))));
    assert_eq!(helper_runs(&host), [] as [Cmd; 0]);
}

#[tokio::test]
async fn an_expected_failure_is_a_result_and_a_crash_is_an_error() {
    let host = home_host();
    let m = manager(&host);
    let read = strings(&["a.txt", "", ""]);
    host.reply("setpriv", 0, r#"{"error":"not_found"}"#);
    let out = m.agent_input(AGENT, 3, "home_read", &read).await.unwrap();
    assert_eq!(out.result, br#"{"error":"not_found"}"#);
    host.reply("setpriv", 2, "");
    let crashed = m.agent_input(AGENT, 3, "home_read", &read).await;
    assert!(matches!(
        crashed,
        Err(DesktopError::CommandFailed { status: 2, .. })
    ));
    host.reply("setpriv", 0, "Traceback");
    let garbled = m.agent_input(AGENT, 3, "home_read", &read).await;
    assert!(matches!(garbled, Err(DesktopError::Host(_))));
}

/// A temp home for the helper; `None` (the test is skipped) when python3 is not on `PATH`.
fn temp_home() -> Option<tempfile::TempDir> {
    let probe = Command::new("python3").arg("--version").output();
    if !probe.is_ok_and(|out| out.status.success()) {
        eprintln!("python3 is not on PATH: the home_files.py tests are skipped");
        return None;
    }
    Some(tempfile::tempdir().unwrap())
}

/// Runs the helper as the daemon does (cleared environment, request on stdin) and parses it.
fn helper(home: &Path, kind: &str, args: &[&str]) -> Value {
    let mut child = Command::new("python3")
        .args(["-I", "-c", HOME_FILES_SCRIPT])
        .env_clear()
        .env("HOME", home)
        .env("PATH", HOME_FILES_PATH)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let request = json!({"kind": kind, "args": args}).to_string();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(request.as_bytes()).unwrap();
    drop(stdin);
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{kind} {args:?} crashed");
    serde_json::from_slice(&out.stdout).unwrap()
}

fn error(home: &Path, kind: &str, args: &[&str]) -> Value {
    helper(home, kind, args)["error"].clone()
}

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn mode(path: &Path) -> u32 {
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

#[test]
fn a_symlink_anywhere_in_the_path_and_dot_dot_are_refused() {
    let Some(dir) = temp_home() else { return };
    let (home, outside) = (dir.path().join("home"), dir.path().join("outside"));
    fs::create_dir_all(home.join("real")).unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(home.join("real/a.txt"), "secret").unwrap();
    symlink(home.join("real"), home.join("link")).unwrap();
    symlink(home.join("real/a.txt"), home.join("real/l.txt")).unwrap();
    symlink(&outside, home.join("out")).unwrap();
    for path in ["link/a.txt", "real/l.txt"] {
        let got = error(&home, "home_read", &[path, "", ""]);
        assert_eq!(got, "link_refused", "{path}");
    }
    let got = error(&home, "home_write", &["out/x.txt", "x", "", ""]);
    assert_eq!(got, "link_refused");
    let got = error(&home, "home_delete", &["real/l.txt", ""]);
    assert_eq!(got, "link_refused");
    let got = error(&home, "home_grep", &["link", "s", "", ""]);
    assert_eq!(got, "link_refused");
    assert!(!outside.join("x.txt").exists());
    for path in ["real/../real/a.txt", "..", "a\\b", "/etc/passwd", "a\0b"] {
        let got = error(&home, "home_read", &[path, "", ""]);
        assert_eq!(got, "bad_path", "{path:?}");
    }
}

#[test]
fn read_pages_by_characters_and_reports_the_whole_file_s_sha() {
    let Some(home) = temp_home() else { return };
    let text = "é".repeat(30_000);
    fs::write(home.path().join("big.txt"), &text).unwrap();
    let first = helper(home.path(), "home_read", &["big.txt", "", ""]);
    assert_eq!(first["content"].as_str().unwrap().chars().count(), 24_000);
    assert_eq!(
        (&first["offset"], &first["next_offset"]),
        (&json!(0), &json!(24_000))
    );
    assert_eq!(first["total_chars"], 30_000);
    assert_eq!(first["sha256"], sha(text.as_bytes()));
    let rest = helper(home.path(), "home_read", &["big.txt", "24000", "10"]);
    assert_eq!(
        (&rest["content"], &rest["next_offset"]),
        (&json!("éééééééééé"), &json!(24_010))
    );
    let last = helper(home.path(), "home_read", &["big.txt", "29990", ""]);
    assert_eq!(last["next_offset"], Value::Null);
    let got = error(home.path(), "home_read", &["none.txt", "", ""]);
    assert_eq!(got, "not_found");
    assert_eq!(error(home.path(), "home_read", &[".", "", ""]), "bad_path");
}

#[test]
fn writes_and_deletes_check_existence_and_the_expected_sha() {
    let Some(home) = temp_home() else { return };
    let h = home.path();
    let made = helper(h, "home_write", &["new/dir/a.txt", "one", "", "1"]);
    assert_eq!(made, json!({"sha256": sha(b"one"), "bytes": 3}));
    assert_eq!(
        (mode(&h.join("new/dir/a.txt")), mode(&h.join("new/dir"))),
        (0o600, 0o700)
    );
    let got = error(h, "home_write", &["new/dir/a.txt", "two", "", "1"]);
    assert_eq!(got, "exists");
    fs::set_permissions(h.join("new/dir/a.txt"), fs::Permissions::from_mode(0o640)).unwrap();
    let stale = sha(b"other");
    let got = error(h, "home_write", &["new/dir/a.txt", "two", &stale, ""]);
    assert_eq!(got, "version_mismatch");
    let got = error(h, "home_delete", &["new/dir/a.txt", &stale]);
    assert_eq!(got, "version_mismatch");
    let current = sha(b"one");
    helper(h, "home_write", &["new/dir/a.txt", "two", &current, ""]);
    assert_eq!(fs::read_to_string(h.join("new/dir/a.txt")).unwrap(), "two");
    assert_eq!(
        mode(&h.join("new/dir/a.txt")),
        0o640,
        "an existing file keeps its mode"
    );
    let got = error(h, "home_write", &["gone/b.txt", "x", &current, ""]);
    assert_eq!(got, "not_found");
    assert!(
        !h.join("gone").exists(),
        "no folder is made for a versioned write"
    );
    assert_eq!(error(h, "home_delete", &["new/dir", ""]), "is_directory");
    let deleted = helper(h, "home_delete", &["new/dir/a.txt", &sha(b"two")]);
    assert_eq!(deleted, json!({"deleted": true}));
    assert!(!h.join("new/dir/a.txt").exists());
}

#[test]
fn edits_apply_in_order_and_all_or_nothing() {
    let Some(home) = temp_home() else { return };
    let (h, file) = (home.path(), home.path().join("e.txt"));
    fs::write(&file, "one two three\nx\nx\n").unwrap();
    let edits = json!([{"old_string": "one", "new_string": "1"},
        {"old_string": "1 two", "new_string": "2"}]);
    helper(h, "home_edit", &["e.txt", &edits.to_string(), ""]);
    assert_eq!(fs::read_to_string(&file).unwrap(), "2 three\nx\nx\n");
    let partial = json!([{"old_string": "three", "new_string": "3"},
        {"old_string": "missing", "new_string": "m"}]);
    let refused = helper(h, "home_edit", &["e.txt", &partial.to_string(), ""]);
    assert_eq!(refused, json!({"error": "no_match", "edit_index": 1}));
    let twice = json!([{"old_string": "x", "new_string": "y"}]);
    let refused = helper(h, "home_edit", &["e.txt", &twice.to_string(), ""]);
    let lines = json!([{"line": 2, "text": "x"}, {"line": 3, "text": "x"}]);
    assert_eq!(
        refused,
        json!({"error": "not_unique", "edit_index": 0, "lines": lines})
    );
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        "2 three\nx\nx\n",
        "nothing was written"
    );
    let stale = sha(b"other");
    let mismatch = error(h, "home_edit", &["e.txt", &twice.to_string(), &stale]);
    assert_eq!(mismatch, "version_mismatch");
}

#[test]
fn a_hard_linked_file_is_not_written_and_a_binary_file_is_not_text() {
    let Some(home) = temp_home() else { return };
    let h = home.path();
    fs::write(h.join("a.txt"), "keep").unwrap();
    fs::hard_link(h.join("a.txt"), h.join("b.txt")).unwrap();
    let got = error(h, "home_write", &["a.txt", "new", "", ""]);
    assert_eq!(got, "link_refused");
    let edit = json!([{"old_string": "keep", "new_string": "k"}]).to_string();
    assert_eq!(error(h, "home_edit", &["b.txt", &edit, ""]), "link_refused");
    assert_eq!(fs::read_to_string(h.join("a.txt")).unwrap(), "keep");
    fs::write(h.join("bin.dat"), b"ab\0cd").unwrap();
    assert_eq!(error(h, "home_read", &["bin.dat", "", ""]), "not_text");
    let found = helper(h, "home_grep", &[".", "ab", "", ""]);
    assert_eq!(found["matches"], json!([]));
}

#[test]
fn grep_and_glob_skip_git_node_modules_and_target_unless_the_path_names_them() {
    let Some(home) = temp_home() else { return };
    let h = home.path();
    for dir in ["src", ".git", "node_modules/m", "target"] {
        fs::create_dir_all(h.join(dir)).unwrap();
        fs::write(h.join(dir).join("f.txt"), "a\nNeedle here\n").unwrap();
    }
    let found = helper(h, "home_grep", &[".", "needle", "true", ""]);
    let one = json!([{"path": "~/src/f.txt", "line": 2, "text": "Needle here"}]);
    assert_eq!(
        (&found["matches"], &found["truncated"]),
        (&one, &json!(false))
    );
    let case = helper(h, "home_grep", &[".", "needle", "", ""]);
    assert_eq!(case["matches"], json!([]));
    let globbed = helper(h, "home_glob", &[".", "**/*.txt", ""]);
    assert_eq!(
        globbed,
        json!({"paths": ["~/src/f.txt"], "truncated": false})
    );
    let named = helper(h, "home_glob", &["node_modules", "**/*.txt", ""]);
    assert_eq!(named["paths"], json!(["~/node_modules/m/f.txt"]));
}

#[test]
fn list_pages_one_folder_by_name() {
    let Some(home) = temp_home() else { return };
    let h = home.path();
    fs::create_dir(h.join("d")).unwrap();
    for n in 0..=100 {
        fs::write(h.join(format!("d/f{n:03}")), "x").unwrap();
    }
    symlink(h.join("d"), h.join("d/link")).unwrap();
    let first = helper(h, "home_list", &["d/", ""]);
    assert_eq!(first["entries"].as_array().unwrap().len(), 100);
    assert_eq!(
        first["entries"][0],
        json!({"name": "f000", "kind": "file", "size": 1})
    );
    assert_eq!(first["next_cursor"], "f099");
    let rest = helper(h, "home_list", &["d/", "f099"]);
    let entries = rest["entries"].as_array().unwrap().iter();
    let names: Vec<&str> = entries.map(|e| e["name"].as_str().unwrap()).collect();
    assert_eq!(
        (names, &rest["next_cursor"]),
        (vec!["f100", "link"], &Value::Null)
    );
    assert_eq!(rest["entries"][1]["kind"], "link");
    let top = helper(h, "home_list", &["d", ""]);
    let size = fs::metadata(h.join("d")).unwrap().len();
    assert_eq!(
        top["entries"],
        json!([{"name": "d", "kind": "dir", "size": size}])
    );
}
