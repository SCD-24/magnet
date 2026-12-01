//! `program_log_marks`: file metadata of program logs, read as the agent, never following a
//! symlink, and never the content.

use super::programs_marks::{ProgramLogMark, LOG_MARKS_MAX_NAMES, MARKS_READER};
use super::programs_tests::{vsock, ID};
use super::session_tests::{healthy_host, strings, AGENT};
use crate::error::DesktopError;
use crate::host::LimitedReply;

fn reply(stdout: &str) -> LimitedReply {
    LimitedReply {
        stdout: stdout.as_bytes().to_vec(),
        ..LimitedReply::default()
    }
}

#[tokio::test]
async fn marks_come_from_one_stat_as_the_homes_owner_with_the_logs_own_paths() {
    let host = healthy_host();
    let m = vsock(&host);
    host.reply("stat -c %u", 0, "20001\n");
    host.reply_limited(
        "setpriv",
        reply("regular file|120|1795214849.000000007\nregular empty file|0|5.000000000\n"),
    );
    let names = strings(&["web", "api"]);
    let marks = m.program_log_marks(AGENT, &names).await.unwrap();
    let expected = [
        ("web", 120, 1_795_214_849_000_000_007),
        ("api", 0, 5_000_000_000),
    ];
    let expected: Vec<_> = expected
        .into_iter()
        .map(|(name, size, mtime_ns)| ProgramLogMark {
            name: name.into(),
            size,
            mtime_ns,
        })
        .collect();
    assert_eq!(marks, expected);
    let line = host.lines().pop().unwrap();
    assert!(
        line.starts_with("setpriv --reuid=20001 --regid=20001 --clear-groups --no-new-privs -- env -i /bin/sh -c"),
        "{line}"
    );
    assert!(line.contains(".magnet-programs/web.log"), "{line}");
    assert!(line.contains(".magnet-programs/api.log"), "{line}");
    assert!(!line.contains(".log.1"), "only the log itself: {line}");
    let limits = host.limits();
    assert_eq!(limits.len(), 1, "bounded, one command for all names");
}

#[tokio::test]
async fn a_log_that_is_not_a_regular_file_or_cannot_be_read_is_left_out() {
    let host = healthy_host();
    let m = vsock(&host);
    host.reply("stat -c %u", 0, "20001\n");
    host.reply_limited(
        "setpriv",
        reply("symbolic link|9|1.000000000\n-\nregular file|3|2.000000000\n"),
    );
    let names = strings(&["link", "gone", "web"]);
    let marks = m.program_log_marks(AGENT, &names).await.unwrap();
    let names: Vec<_> = marks.iter().map(|m| m.name.as_str()).collect();
    assert_eq!(names, ["web"]);
}

#[tokio::test]
async fn a_short_answer_leaves_out_the_names_it_did_not_cover() {
    let host = healthy_host();
    let m = vsock(&host);
    host.reply("stat -c %u", 0, "20001\n");
    host.reply_limited("setpriv", reply("regular file|3|2.000000000\n"));
    let names = strings(&["a", "b"]);
    let marks = m.program_log_marks(AGENT, &names).await.unwrap();
    assert_eq!(marks.len(), 1);
    assert_eq!(marks[0].name, "a");
}

#[tokio::test]
async fn an_agent_without_a_home_has_no_marks_and_no_command_runs() {
    let host = healthy_host();
    let m = vsock(&host);
    host.reply("stat -c %u", 1, "");
    let marks = m
        .program_log_marks(AGENT, &strings(&["web"]))
        .await
        .unwrap();
    assert_eq!(marks, []);
    assert!(!host.lines().iter().any(|l| l.starts_with("setpriv")));
}

#[tokio::test]
async fn a_home_owned_by_a_non_agent_uid_is_refused_and_nothing_runs_as_it() {
    let host = healthy_host();
    let m = vsock(&host);
    host.reply("stat -c %u", 0, "0\n");
    let err = m.program_log_marks(AGENT, &strings(&["web"])).await;
    assert!(matches!(err, Err(DesktopError::Policy(_))), "{err:?}");
    assert!(!host.lines().iter().any(|l| l.starts_with("setpriv")));
}

#[tokio::test]
async fn a_failed_or_hung_stat_is_an_error_never_an_empty_answer() {
    let host = healthy_host();
    let m = vsock(&host);
    host.reply("stat -c %u", 0, "20001\n");
    let hung = LimitedReply {
        hangs: true,
        ..LimitedReply::default()
    };
    host.reply_limited("setpriv", hung);
    assert!(m
        .program_log_marks(AGENT, &strings(&["web"]))
        .await
        .is_err());
    let failed = LimitedReply {
        status: 1,
        ..LimitedReply::default()
    };
    host.reply_limited("setpriv", failed);
    assert!(m
        .program_log_marks(AGENT, &strings(&["web"]))
        .await
        .is_err());
}

#[tokio::test]
async fn bad_agents_and_names_are_refused_before_any_command() {
    let host = healthy_host();
    let m = vsock(&host);
    let ok = strings(&["web"]);
    assert!(matches!(
        m.program_log_marks("bad", &ok).await,
        Err(DesktopError::InvalidArgument(_))
    ));
    for bad in ["../x", "a b", "A", "", "-x", "x/y", "web.log"] {
        let names = strings(&[bad]);
        let err = m.program_log_marks(AGENT, &names).await;
        assert!(
            matches!(err, Err(DesktopError::InvalidArgument(_))),
            "{bad}"
        );
    }
    let many: Vec<String> = (0..=LOG_MARKS_MAX_NAMES).map(|i| format!("p{i}")).collect();
    let err = m.program_log_marks(AGENT, &many).await;
    assert!(matches!(err, Err(DesktopError::InvalidArgument(_))));
    assert!(host.lines().is_empty(), "{:?}", host.lines());
    assert_eq!(ID, ID.to_ascii_lowercase());
}

/// Runs the real reader script with `/bin/sh` over `paths`.
fn run_reader(paths: &[&std::path::Path]) -> Vec<String> {
    let out = std::process::Command::new("/bin/sh")
        .args(["-c", MARKS_READER, "program"])
        .args(paths)
        .output()
        .unwrap();
    assert!(out.status.success());
    String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect()
}

#[test]
fn the_real_reader_reports_a_symlink_as_a_link_and_a_missing_file_as_a_dash() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("web.log");
    std::fs::write(&log, "0123456789").unwrap();
    let link = dir.path().join("link.log");
    std::os::unix::fs::symlink(&log, &link).unwrap();
    let dangling = dir.path().join("dangling.log");
    std::os::unix::fs::symlink(dir.path().join("nowhere"), &dangling).unwrap();
    let gone = dir.path().join("gone.log");
    let lines = run_reader(&[&log, &link, &dangling, &gone]);
    assert_eq!(lines.len(), 4, "{lines:?}");
    assert!(lines[0].starts_with("regular file|10|"), "{lines:?}");
    assert!(lines[1].starts_with("symbolic link|"), "{lines:?}");
    assert!(lines[2].starts_with("symbolic link|"), "{lines:?}");
    assert_eq!(lines[3], "-");
    let parsed = super::programs_marks::parse_line("web", &lines[0]).unwrap();
    assert_eq!(parsed.size, 10);
    assert!(parsed.mtime_ns > 0);
    for l in &lines[1..3] {
        assert_eq!(super::programs_marks::parse_line("x", l), None);
    }
}

#[test]
fn the_reader_changes_its_mark_when_the_log_grows() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("web.log");
    std::fs::write(&log, "a").unwrap();
    let before = run_reader(&[&log]);
    std::fs::write(&log, "ab").unwrap();
    let after = run_reader(&[&log]);
    assert_ne!(before, after);
}
