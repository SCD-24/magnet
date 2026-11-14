use super::safety::{setgid_refused, skip, SETGID_WHY};
use super::*;

#[tokio::test]
async fn a_pulled_change_is_group_writable_and_is_not_uploaded_back() {
    if setgid_refused() {
        skip(
            "a_pulled_change_is_group_writable_and_is_not_uploaded_back",
            SETGID_WHY,
        );
        return;
    }
    let mut env = env();
    env.fake
        .server_write("docs/a/report.md", "from the user", AGENT_B);
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    assert_eq!(env.read("docs/a/report.md"), "from the user");
    let file = std::fs::metadata(env.path("docs/a/report.md")).unwrap();
    assert_eq!(file.mode() & 0o777, 0o660);
    for dir in ["docs", "docs/a"] {
        let m = std::fs::metadata(env.path(dir)).unwrap();
        assert_eq!(m.mode() & 0o7777, 0o2770, "{dir}");
    }
    env.fake.clear_calls();

    // The kernel reports the daemon's own write like any other; it must not echo back.
    env.settle(written("docs/a/report.md"), Some(0)).await;
    env.settle(moved(".~sync-1", "docs/a/report.md"), Some(0))
        .await;
    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
    assert_eq!(env.syncer.known("docs/a/report.md").unwrap().version, 1);
}

#[tokio::test]
async fn pull_leaves_no_scratch_file_behind() {
    let mut env = env();
    env.fake.server_write("a.txt", "x", AGENT_B);
    env.syncer.pull().await.unwrap();
    let names: Vec<_> = std::fs::read_dir(env.path(""))
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names, ["a.txt"]);
}

#[tokio::test]
async fn the_cursor_is_persisted_and_pulls_resume_from_it() {
    let mut env = env();
    env.fake.server_write("a.txt", "one", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.syncer.cursor(), "1");
    let saved = std::fs::read_to_string(env.dir.path().join("state/shared.cursor")).unwrap();
    assert_eq!(
        saved, "1",
        "an older daemon reads the cursor file as the cursor"
    );

    let mut again = syncer(config(env.dir.path()), &env.fake, Some(AGENT_A));
    again.load().await;
    assert_eq!(again.cursor(), "1");
    assert_eq!(again.known("a.txt").unwrap().version, 1);
    env.fake.clear_calls();
    assert_eq!(again.pull().await.unwrap(), 0);
    assert_eq!(env.fake.calls(), ["list 1"]);

    env.fake.server_write("b.txt", "two", AGENT_B);
    assert_eq!(again.pull().await.unwrap(), 1);
    assert_eq!(again.cursor(), "2");
}

#[tokio::test]
async fn pull_without_any_agent_on_the_vm_does_nothing() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    fake.server_write("a.txt", "x", AGENT_B);
    let mut s = syncer(config(dir.path()), &fake, None);
    assert_eq!(s.pull().await.unwrap(), 0);
    assert!(fake.calls().is_empty());
}

#[tokio::test]
async fn a_corrupt_download_is_retried_then_skipped_as_diverged_after_the_budget() {
    let mut env = env();
    env.fake.server_write("a.txt", "good", AGENT_B);
    env.fake.server_write("b.txt", "after", AGENT_B);
    env.fake
        .st
        .lock()
        .unwrap()
        .objects
        .insert(format!("mem://{}", sha_hex(b"good")), b"tampered".to_vec());
    for _ in 0..9 {
        assert!(env.syncer.pull().await.is_err());
        assert_eq!(env.syncer.cursor(), "");
        assert!(!env.path("a.txt").exists());
        assert!(!env.path("b.txt").exists());
    }
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    assert_eq!(env.read("b.txt"), "after");
    assert!(!env.path("a.txt").exists());
    assert_eq!(env.syncer.cursor(), "2");
    assert_eq!(env.syncer.diverged.get("a.txt").map(|d| d.version), Some(1));
    assert!(env.syncer.known("a.txt").is_none());
}

#[tokio::test]
async fn a_download_that_fails_once_is_applied_on_the_next_pull() {
    let mut env = env();
    env.fake.server_write("a.txt", "one", AGENT_B);
    env.fake.fail_downloads("a.txt", 1);
    assert!(env.syncer.pull().await.is_err());
    assert!(!env.path("a.txt").exists());
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    assert_eq!(env.read("a.txt"), "one");
    assert!(env.syncer.diverged.is_empty());
}

#[tokio::test]
async fn an_object_store_outage_never_uses_up_the_apply_budget() {
    let mut env = env();
    env.fake.server_write("a.txt", "one", AGENT_B);
    let outages = [
        SyncError::Transfer("connection refused".into()),
        SyncError::Store { status: 503 },
    ];
    for outage in outages {
        env.fake.st.lock().unwrap().store_down = Some(outage);
        for _ in 0..12 {
            assert!(env.syncer.pull().await.is_err());
        }
        assert_eq!(env.syncer.cursor(), "");
        assert!(env.syncer.diverged.is_empty());
    }
    env.fake.st.lock().unwrap().store_down = None;
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    assert_eq!(env.read("a.txt"), "one");
}

#[tokio::test]
async fn a_download_the_store_keeps_refusing_is_skipped_after_the_budget() {
    // A body that cannot arrive within the transfer limit is a failure of that object.
    let failures = [
        SyncError::Store { status: 403 },
        SyncError::TransferTimedOut("body still arriving".into()),
    ];
    for err in failures {
        let mut env = env();
        env.fake.server_write("a.txt", "one", AGENT_B);
        env.fake.fail_downloads_with("a.txt", 10, err);
        for _ in 0..9 {
            assert!(env.syncer.pull().await.is_err());
        }
        assert_eq!(env.syncer.pull().await.unwrap(), 0);
        assert_eq!(env.syncer.diverged.get("a.txt").map(|d| d.version), Some(1));
    }
}

#[tokio::test(start_paused = true)]
async fn a_change_failing_transiently_past_the_bound_is_skipped_and_later_changes_apply() {
    let mut env = env();
    env.fake.server_write("a.txt", "one", AGENT_B);
    env.fake.server_write("b.txt", "two", AGENT_B);
    let unavailable = SyncError::Store { status: 503 };
    env.fake.fail_downloads_with("a.txt", u32::MAX, unavailable);
    assert!(env.syncer.pull().await.is_err());
    tokio::time::advance(Duration::from_mins(59)).await;
    assert!(env.syncer.pull().await.is_err());
    assert_eq!(env.syncer.cursor(), "");
    assert!(env.syncer.diverged.is_empty());
    tokio::time::advance(Duration::from_mins(2)).await;
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    assert_eq!(env.read("b.txt"), "two");
    assert!(!env.path("a.txt").exists());
    assert_eq!(env.syncer.diverged.get("a.txt").map(|d| d.version), Some(1));
    assert_eq!(env.syncer.cursor(), "2");
}

#[tokio::test]
async fn a_server_path_that_escapes_the_root_is_ignored() {
    let mut env = env();
    env.fake.server_write("../evil.txt", "x", AGENT_B);
    env.fake.server_write("ok.txt", "y", AGENT_B);
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    assert!(!env.dir.path().join("evil.txt").exists());
    assert_eq!(env.read("ok.txt"), "y");
}

#[tokio::test]
async fn a_fifo_at_a_synced_path_is_skipped_without_stalling_the_pull() {
    let mut env = env();
    let fifo =
        std::ffi::CString::new(env.path("pipe").into_os_string().into_encoded_bytes()).unwrap();
    // SAFETY: `fifo` is a valid NUL-terminated path that outlives the call.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    env.fake.server_write("pipe", "remote", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert!(env.syncer.known("pipe").is_none());
    assert_eq!(env.read("ok.txt"), "fine");
}

#[tokio::test]
async fn a_skipped_remote_version_behind_a_symlink_is_never_overwritten() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    let outside = env.dir.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("t"), "outside").unwrap();
    std::fs::remove_file(env.path("f.txt")).unwrap();
    std::os::unix::fs::symlink(outside.join("t"), env.path("f.txt")).unwrap();
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.syncer.pull().await.unwrap();
    std::fs::remove_file(env.path("f.txt")).unwrap();
    env.write("f.txt", "mine");
    env.settle(written("f.txt"), Some(UID_A)).await;

    assert_eq!(
        env.fake.content("f.txt").as_deref(),
        Some("v2"),
        "the version this VM never applied survives"
    );
    let copy = format!("f (conflict {}).txt", handle_of(AGENT_A));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("mine"));
    assert_eq!(
        std::fs::read_to_string(outside.join("t")).unwrap(),
        "outside"
    );
}

#[tokio::test]
async fn a_skipped_remote_version_survives_a_daemon_restart() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    std::fs::remove_file(env.path("f.txt")).unwrap();
    std::fs::create_dir(env.path("f.txt")).unwrap();
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.syncer.pull().await.unwrap();

    env.syncer = syncer(config(env.dir.path()), &env.fake, Some(AGENT_A));
    env.syncer.load().await;
    std::fs::remove_dir(env.path("f.txt")).unwrap();
    env.write("f.txt", "mine");
    env.settle(written("f.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.content("f.txt").as_deref(), Some("v2"));
    let copy = format!("f (conflict {}).txt", handle_of(AGENT_A));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("mine"));
}

#[tokio::test]
async fn a_skipped_remote_version_deleted_since_lets_the_local_file_be_created() {
    let mut env = env();
    std::fs::create_dir(env.path("f.txt")).unwrap();
    env.fake.server_write("f.txt", "remote", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.st.lock().unwrap().files.remove("f.txt");
    std::fs::remove_dir(env.path("f.txt")).unwrap();
    env.write("f.txt", "mine");
    env.settle(written("f.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.content("f.txt").as_deref(), Some("mine"));
    assert_eq!(env.fake.paths(), ["f.txt"], "no conflict copy needed");
}

#[tokio::test]
async fn a_directory_at_a_synced_path_is_skipped_without_stalling_the_pull() {
    let mut env = env();
    env.fake.server_write("a.txt", "v1", AGENT_B);
    env.syncer.pull().await.unwrap();
    std::fs::remove_file(env.path("a.txt")).unwrap();
    std::fs::create_dir(env.path("a.txt")).unwrap();
    env.fake.server_write("a.txt", "v2", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert!(env.path("a.txt").is_dir());
    assert_eq!(env.syncer.known("a.txt").unwrap().version, 1);
}

#[tokio::test]
async fn a_huge_local_file_is_not_read_and_the_remote_version_is_kept_as_diverged() {
    let mut env = env();
    env.write("big.bin", "v1");
    env.settle(written("big.bin"), Some(UID_A)).await;
    let huge = 50 * 1024 * 1024 * 1024;
    std::fs::OpenOptions::new()
        .write(true)
        .open(env.path("big.bin"))
        .unwrap()
        .set_len(huge)
        .unwrap();
    env.fake.server_write("big.bin", "theirs", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert_eq!(
        std::fs::metadata(env.path("big.bin")).unwrap().len(),
        huge,
        "the local file is left untouched"
    );
    assert_eq!(
        env.syncer.diverged.get("big.bin").map(|d| d.version),
        Some(2)
    );
    assert_eq!(env.fake.content("big.bin").as_deref(), Some("theirs"));
}

#[tokio::test]
async fn a_server_delete_removes_the_unchanged_local_file() {
    if setgid_refused() {
        skip(
            "a_server_delete_removes_the_unchanged_local_file",
            SETGID_WHY,
        );
        return;
    }
    let mut env = env();
    env.fake.server_write("docs/a.txt", "x", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.server_delete("docs/a.txt");
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    assert!(!env.path("docs/a.txt").exists());
    assert!(env.path("docs").is_dir(), "directories are left");
    assert!(env.syncer.known("docs/a.txt").is_none());

    // The watcher reports the daemon's own unlink: nothing is sent back.
    env.fake.clear_calls();
    env.settle(deleted("docs/a.txt"), Some(0)).await;
    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
}

#[tokio::test]
async fn a_server_move_removes_the_old_local_path_and_writes_the_new_one() {
    let mut env = env();
    env.fake.server_write("a.txt", "x", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.server_move("a.txt", "b.txt", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert!(!env.path("a.txt").exists());
    assert_eq!(env.read("b.txt"), "x");
    assert!(env.syncer.known("a.txt").is_none());
    assert_eq!(env.syncer.known("b.txt").unwrap().version, 2);
}

#[tokio::test]
async fn an_edit_of_a_file_deleted_on_the_server_comes_back_as_a_new_file() {
    let mut env = env();
    env.write("a.txt", "v1");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.fake.server_delete("a.txt");

    // The agent edits its stale copy before the delete was pulled.
    env.write("a.txt", "edited");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.flush(60_000).await;
    assert_eq!(env.read("a.txt"), "edited");
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("edited"));
    assert_eq!(env.syncer.known("a.txt").unwrap().version, 2);
    assert!(env.fake.unconditional_writes().is_empty());
}

#[tokio::test]
async fn a_server_delete_keeps_a_locally_edited_file_and_uploads_it() {
    let mut env = env();
    env.fake.server_write("a.txt", "theirs", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.write("a.txt", "mine");
    env.fake.server_delete("a.txt");
    assert_eq!(env.syncer.pull().await.unwrap(), 0);
    assert_eq!(env.read("a.txt"), "mine");
    assert!(env.syncer.known("a.txt").is_none());

    env.flush(60_000).await;
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("mine"));
    assert_eq!(env.syncer.known("a.txt").unwrap().version, 2);
}

#[tokio::test]
async fn a_server_delete_leaves_a_never_synced_local_file_alone() {
    let mut env = env();
    env.fake.server_write("a.txt", "theirs", AGENT_B);
    env.fake.server_delete("a.txt");
    env.write("a.txt", "local only");
    assert_eq!(env.syncer.pull().await.unwrap(), 0);
    assert_eq!(env.read("a.txt"), "local only");
    assert!(env.syncer.known("a.txt").is_none());
}
