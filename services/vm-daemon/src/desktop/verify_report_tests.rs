//! Tests of the report a check leaves in the tree: what is read, how it is capped, and how
//! `GetVerify` answers it. The files are made in a temp dir by the test's own user.

use std::fs;
use std::os::unix::fs::{symlink, MetadataExt};
use std::path::Path;

use guard_proto::vmdaemon::v1::{StartVerifyRequest, VerifyCheckResult, VerifyState};

use super::super::super::session::DesktopManager;
use super::super::status::write_status;
use super::super::tests::{fixture, request, run_id, with_setup};
use super::super::Status;
use super::{read_report, read_tree_report, save_report, REPORT_MAX_BYTES};
use crate::transport::Transport;

/// A tree in a temp dir with the report `out/report.txt` of `len` bytes, and its owner.
fn tree(len: usize) -> (tempfile::TempDir, u32) {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("out")).unwrap();
    fs::write(dir.path().join("out/report.txt"), vec![b'r'; len]).unwrap();
    let uid = fs::metadata(dir.path()).unwrap().uid();
    (dir, uid)
}

const NOTHING: (Vec<u8>, bool) = (Vec::new(), false);

#[test]
fn a_regular_file_of_the_verify_user_is_returned_whole() {
    let (dir, uid) = tree(5);
    let got = read_report(dir.path(), "out/report.txt", uid, 1_048_576);
    assert_eq!(got, (b"rrrrr".to_vec(), false));
}

#[test]
fn a_symlink_a_folder_a_missing_file_and_an_escape_give_nothing() {
    let (dir, uid) = tree(5);
    let root = dir.path();
    symlink(root.join("out/report.txt"), root.join("link")).unwrap();
    symlink(root.join("out"), root.join("dirlink")).unwrap();
    fs::write(dir.path().with_extension("outside"), b"secret").unwrap();
    let escape = format!(
        "../{}",
        root.with_extension("outside")
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
    );
    for rel in [
        "link",
        "dirlink/report.txt",
        "out",
        "none",
        escape.as_str(),
        "/etc/passwd",
    ] {
        assert_eq!(read_report(root, rel, uid, 1_048_576), NOTHING, "{rel}");
    }
    fs::remove_file(root.with_extension("outside")).unwrap();
}

#[test]
fn a_report_of_another_user_or_with_two_links_gives_nothing() {
    let (dir, uid) = tree(5);
    let root = dir.path();
    assert_eq!(
        read_report(root, "out/report.txt", uid + 1, 1_048_576),
        NOTHING
    );
    fs::hard_link(root.join("out/report.txt"), root.join("second")).unwrap();
    assert_eq!(read_report(root, "out/report.txt", uid, 1_048_576), NOTHING);
}

#[test]
fn the_owner_a_report_must_have_is_the_owner_of_the_tree_the_verify_unit_made() {
    let (dir, _) = tree(5);
    let got = read_tree_report(dir.path(), "out/report.txt", 1_048_576);
    assert_eq!(got, (b"rrrrr".to_vec(), false));
    let missing = dir.path().join("no-tree");
    assert_eq!(
        read_tree_report(&missing, "out/report.txt", 1_048_576),
        NOTHING
    );
}

#[test]
fn the_per_check_and_the_per_run_caps_cut_and_flag() {
    let (dir, uid) = tree(REPORT_MAX_BYTES + 1);
    let (bytes, cut) = read_report(dir.path(), "out/report.txt", uid, 1_048_576);
    assert_eq!((bytes.len(), cut), (REPORT_MAX_BYTES, true));
    let (exact, _) = tree(REPORT_MAX_BYTES);
    let (bytes, cut) = read_report(exact.path(), "out/report.txt", uid, 1_048_576);
    assert_eq!((bytes.len(), cut), (REPORT_MAX_BYTES, false));
    // What is left of the run's budget caps the next report.
    let (bytes, cut) = read_report(exact.path(), "out/report.txt", uid, 10);
    assert_eq!((bytes, cut), (vec![b'r'; 10], true));
    assert_eq!(
        read_report(exact.path(), "out/report.txt", uid, 0),
        (Vec::new(), true)
    );
}

#[tokio::test]
async fn get_verify_answers_the_kept_report_which_the_status_file_does_not_hold() {
    let f = fixture(Transport::Vsock);
    let (root, run) = (f.root.path().join("status"), run_id(1).to_ascii_lowercase());
    let mut status = Status {
        results: vec![VerifyCheckResult {
            id: "lint".into(),
            ran: true,
            report_truncated: true,
            ..VerifyCheckResult::default()
        }],
        ..Status::default()
    };
    status.set_state(VerifyState::Done);
    write_status(&root, &run, &status).unwrap();
    save_report(&root, &run, "lint", b"<report/>").unwrap();
    let kept = root.join(&run).join("report-lint");
    assert_eq!(fs::metadata(&kept).unwrap().mode() & 0o777, 0o600);
    let text = fs::read_to_string(root.join(&run).join("status.json")).unwrap();
    assert!(!text.contains("report\""), "{text}");
    let got = f.get(1).await;
    assert_eq!(
        (
            got.results[0].report.as_slice(),
            got.results[0].report_truncated
        ),
        (&b"<report/>"[..], true)
    );
}

#[tokio::test]
async fn a_status_file_from_before_checked_runs_loads() {
    let f = fixture(Transport::Vsock);
    let dir = f
        .root
        .path()
        .join("status")
        .join(run_id(2).to_ascii_lowercase());
    fs::create_dir_all(&dir).unwrap();
    let old = r#"{"state":"VERIFY_STATE_DONE","setup":null,"stopped":false,"error":"",
        "results":[{"id":"lint","exit_code":0,"duration_ms":3,"output_tail":"ok",
        "timed_out":false,"ran":true}]}"#;
    fs::write(dir.join("status.json"), old).unwrap();
    let got = f.get(2).await;
    assert_eq!(got.state(), VerifyState::Done);
    let lint = &got.results[0];
    assert!(
        lint.ran && lint.report.is_empty() && lint.script_text.is_empty(),
        "{lint:?}"
    );
    assert!(!Path::new(&dir.join("report-lint")).exists());
}

#[test]
fn a_malformed_expected_hash_or_report_path_is_refused() {
    let refused = |change: &dyn Fn(&mut StartVerifyRequest)| {
        let mut req = with_setup(0);
        change(&mut req);
        DesktopManager::verify_checked_spec(req)
            .unwrap_err()
            .to_string()
    };
    for hash in [
        "a".repeat(63),
        "A".repeat(64),
        "g".repeat(64),
        "a".repeat(40),
    ] {
        let err = refused(&|r| r.checks[0].expected_script_sha256.clone_from(&hash));
        assert!(err.contains("malformed checks"), "{hash}: {err}");
        let err = refused(&|r| {
            r.setup
                .as_mut()
                .unwrap()
                .expected_script_sha256
                .clone_from(&hash);
        });
        assert!(err.contains("malformed setup"), "{hash}: {err}");
    }
    let long = "a/".repeat(150) + "b";
    for path in [
        "/etc/passwd",
        "../x",
        "a/../../x",
        "a\0b",
        "a\\b",
        "a\nb",
        "a\u{7f}b",
        &long,
    ] {
        let err = refused(&|r| r.checks[0].report_path = path.into());
        assert!(err.contains("malformed checks"), "{path:?}: {err}");
    }
    let ok = |path: &str| {
        let mut req = request(0);
        req.checks[0].report_path = path.into();
        DesktopManager::verify_checked_spec(req).is_ok()
    };
    assert!(ok("out/report.json") && ok(&"a".repeat(300)) && ok("a..b/c"));
}
