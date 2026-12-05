use super::*;

#[tokio::test]
async fn a_write_is_uploaded_as_the_agent_that_wrote_it() {
    let mut env = env();
    env.write("notes.txt", "hello");
    env.settle(written("notes.txt"), Some(UID_B)).await;
    assert_eq!(
        env.fake.calls(),
        [
            format!("put notes.txt {AGENT_B}"),
            format!("commit notes.txt {AGENT_B}")
        ]
    );
    assert_eq!(env.fake.content("notes.txt").as_deref(), Some("hello"));
    assert_eq!(env.syncer.known("notes.txt").unwrap().version, 1);
}

#[tokio::test]
async fn an_upload_carries_the_sha256_of_its_body() {
    let mut env = env();
    env.write("notes.txt", "hello");
    env.settle(written("notes.txt"), Some(UID_B)).await;
    let uploads = env.fake.uploads();
    assert_eq!(uploads.len(), 1);
    assert_eq!(uploads[0].1, b"hello");
    assert_eq!(uploads[0].0, sha_hex(b"hello"));
}

#[tokio::test]
async fn writes_are_debounced_per_path_for_500_ms() {
    let mut env = env();
    env.write("n.txt", "one");
    env.event(written("n.txt"), Some(UID_A), 0);
    env.write("n.txt", "two");
    env.event(written("n.txt"), Some(UID_A), 400);
    env.flush(500).await;
    assert!(
        env.fake.calls().is_empty(),
        "the window restarted at 400 ms"
    );
    env.write("n.txt", "three");
    env.flush(899).await;
    assert!(env.fake.calls().is_empty());
    env.flush(900).await;
    assert_eq!(env.fake.calls().len(), 2, "one put and one commit");
    assert_eq!(env.fake.content("n.txt").as_deref(), Some("three"));
}

#[tokio::test]
async fn a_second_write_replaces_the_file_at_the_known_version() {
    let mut env = env();
    env.write("a.txt", "one");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.write("a.txt", "two");
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("two"));
    assert_eq!(env.syncer.known("a.txt").unwrap().version, 2);
}

#[tokio::test]
async fn a_writer_without_an_agent_falls_back_to_the_default_agent() {
    let mut env = env();
    env.write("r.txt", "x");
    env.settle(written("r.txt"), Some(0)).await;
    assert_eq!(env.fake.calls()[0], format!("put r.txt {AGENT_A}"));
}

#[tokio::test]
async fn a_write_nobody_can_be_blamed_for_is_not_uploaded() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    let mut s = syncer(config(dir.path()), &fake, None);
    std::fs::write(dir.path().join("shared/x.txt"), "x").unwrap();
    let t0 = Instant::now();
    s.ingest(
        FsEvent {
            change: written("x.txt"),
            uid: Some(0),
        },
        t0,
    );
    s.flush_due(t0 + DEBOUNCE).await;
    assert!(fake.calls().is_empty());
}

#[tokio::test]
async fn a_rename_is_exactly_one_move_rpc_and_a_delete_exactly_one_delete_rpc() {
    let mut env = env();
    env.write("a.txt", "data");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.fake.clear_calls();

    std::fs::rename(env.path("a.txt"), env.path("b.txt")).unwrap();
    env.settle(moved("a.txt", "b.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.calls(), [format!("move a.txt>b.txt {AGENT_A}")]);
    assert_eq!(env.fake.paths(), ["b.txt"]);
    assert_eq!(env.syncer.known("b.txt").unwrap().version, 2);
    assert!(env.syncer.known("a.txt").is_none());
    env.fake.clear_calls();

    std::fs::remove_file(env.path("b.txt")).unwrap();
    env.settle(deleted("b.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.calls(), [format!("delete b.txt {AGENT_A}")]);
    assert!(env.fake.paths().is_empty());
}

#[tokio::test]
async fn renaming_a_directory_moves_each_synced_file_once() {
    let mut env = env();
    for f in ["d/x.txt", "d/y.txt"] {
        env.write(f, f);
        env.settle(written(f), Some(UID_A)).await;
    }
    env.fake.clear_calls();
    std::fs::rename(env.path("d"), env.path("e")).unwrap();
    env.settle(moved("d", "e"), Some(UID_A)).await;
    assert_eq!(
        env.fake.calls(),
        [
            format!("move d/x.txt>e/x.txt {AGENT_A}"),
            format!("move d/y.txt>e/y.txt {AGENT_A}")
        ]
    );
}

#[tokio::test]
async fn deleting_a_file_the_server_never_saw_sends_nothing() {
    let mut env = env();
    env.settle(deleted("ghost.txt"), Some(UID_A)).await;
    assert!(env.fake.calls().is_empty());
}

#[tokio::test]
async fn a_download_is_uploaded_once_under_its_final_name_only() {
    let mut env = env();
    env.write("dl.pdf.crdownload", "par");
    env.event(written("dl.pdf.crdownload"), Some(UID_A), 0);
    env.write("dl.pdf.crdownload", "partial");
    env.event(written("dl.pdf.crdownload"), Some(UID_A), 100);
    env.flush(700).await;
    assert!(
        env.fake.calls().is_empty(),
        "scratch names are never uploaded"
    );

    std::fs::rename(env.path("dl.pdf.crdownload"), env.path("dl.pdf")).unwrap();
    env.event(moved("dl.pdf.crdownload", "dl.pdf"), Some(UID_A), 800);
    env.flush(1300).await;
    assert_eq!(
        env.fake.calls(),
        [
            format!("put dl.pdf {AGENT_A}"),
            format!("commit dl.pdf {AGENT_A}")
        ]
    );
    assert_eq!(env.fake.paths(), ["dl.pdf"]);
}

#[tokio::test]
async fn editor_scratch_files_are_ignored() {
    let mut env = env();
    for name in [
        ".~lock.report.odt#",
        "doc.txt.swp",
        "big.zip.crdownload",
        "d/.~tmp",
    ] {
        env.write(name, "x");
        env.event(written(name), Some(UID_A), 0);
    }
    assert!(env.syncer.next_due().is_none(), "nothing was queued");
    env.flush(1000).await;
    assert!(env.fake.calls().is_empty());
}

#[tokio::test]
async fn a_newer_version_the_cursor_already_passed_is_not_overwritten() {
    let mut env = env();
    env.fake.server_write("a.txt", "old", AGENT_B);
    env.syncer.pull().await.unwrap();
    // A newer version committed below the cursor: the list after the cursor is empty.
    env.fake.server_write("a.txt", "newer", AGENT_B);
    env.syncer.cursor = "2".into();
    env.write("a.txt", "mine");
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("newer"));
    assert_eq!(env.read("a.txt"), "newer");
    let copy = conflict_name("a.txt", &handle_of(AGENT_A));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("mine"));
    assert_eq!(env.read(&copy), "mine");
    assert_eq!(env.syncer.known("a.txt").unwrap().version, 2);
    assert!(env.fake.unconditional_writes().is_empty());
}

#[tokio::test]
async fn a_conflict_that_persists_after_a_full_relist_is_an_error_not_an_overwrite() {
    let mut env = env();
    env.write("a.txt", "one");
    env.settle(written("a.txt"), Some(UID_A)).await;
    // Gone on the server, and not listed: the relist brings nothing newer either.
    env.fake.st.lock().unwrap().files.remove("a.txt");
    env.write("a.txt", "mine");
    let r = env.syncer.upload("a.txt", Some(UID_A)).await;
    assert!(
        matches!(&r, Err(SyncError::Protocol(m)) if m == "version conflict persists"),
        "{r:?}"
    );
    assert!(env.fake.paths().is_empty());
    assert_eq!(env.read("a.txt"), "mine");
    assert!(env.fake.unconditional_writes().is_empty());
}

#[tokio::test]
async fn a_relist_leaves_pending_local_edits_of_other_files_alone() {
    let mut env = env();
    env.write("b.txt", "b1");
    env.settle(written("b.txt"), Some(UID_A)).await;
    env.write("a.txt", "one");
    env.settle(written("a.txt"), Some(UID_A)).await;
    // a.txt is gone on the server and not listed: its next write ends in a full relist.
    env.fake.st.lock().unwrap().files.remove("a.txt");
    env.write("b.txt", "b-pending-edit");
    env.write("a.txt", "mine");
    assert!(env.syncer.upload("a.txt", Some(UID_A)).await.is_err());
    assert_eq!(env.read("b.txt"), "b-pending-edit");
    assert_eq!(env.fake.paths(), ["b.txt"], "no conflict copy");
    env.fake.clear_calls();
    env.settle(written("b.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.calls()[0], format!("put b.txt {AGENT_A}"));
    assert_eq!(env.fake.content("b.txt").as_deref(), Some("b-pending-edit"));
    assert_eq!(env.syncer.known("b.txt").map(|k| k.version), Some(2));
    assert!(env.fake.unconditional_writes().is_empty());
}

#[tokio::test]
async fn renaming_onto_an_unpulled_server_file_keeps_that_version() {
    let mut env = env();
    env.write("a.txt", "A");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.fake.server_write("b.txt", "B-unseen", AGENT_B); // not pulled yet
    std::fs::rename(env.path("a.txt"), env.path("b.txt")).unwrap();
    env.settle(moved("a.txt", "b.txt"), Some(UID_A)).await;
    let copy = conflict_name("b.txt", &handle_of(AGENT_A));
    assert_eq!(env.fake.content("b.txt").as_deref(), Some("B-unseen"));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("A"));
    assert_eq!(env.fake.paths(), [copy.as_str(), "b.txt"]);
    assert_eq!(env.read("b.txt"), "B-unseen");
    assert!(env.syncer.known("a.txt").is_none());
    assert!(env.fake.unconditional_writes().is_empty());
}

#[tokio::test]
async fn renaming_a_file_too_large_to_sync_onto_a_taken_name_keeps_the_old_name() {
    let mut env = env();
    env.write("a.txt", "A");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.fake.server_write("b.txt", "B", AGENT_B);
    env.syncer.pull().await.unwrap();
    std::fs::rename(env.path("a.txt"), env.path("b.txt")).unwrap();
    let file = std::fs::OpenOptions::new()
        .write(true)
        .open(env.path("b.txt"))
        .unwrap();
    file.set_len(MAX_FILE_BYTES + 1).unwrap(); // sparse
    env.settle(moved("a.txt", "b.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("A"));
    assert_eq!(env.fake.content("b.txt").as_deref(), Some("B"));
    assert!(env.fake.unconditional_writes().is_empty());
}

#[tokio::test]
async fn a_directory_rename_failing_partway_keeps_the_moves_already_made() {
    let mut env = env();
    for f in ["d/x.txt", "d/y.txt"] {
        env.write(f, f);
        env.settle(written(f), Some(UID_A)).await;
    }
    env.fake.st.lock().unwrap().move_error = Some(("d/y.txt".into(), Code::Unavailable));
    std::fs::rename(env.path("d"), env.path("e")).unwrap();
    let r = env.syncer.rename("d", "e", Some(UID_A)).await;
    assert!(r.is_err(), "{r:?}");
    let mut reloaded = syncer(config(env.dir.path()), &env.fake, Some(AGENT_A));
    reloaded.load().await;
    assert_eq!(reloaded.known("e/x.txt").map(|k| k.version), Some(2));
    assert!(reloaded.known("d/x.txt").is_none());
    assert_eq!(reloaded.known("d/y.txt").map(|k| k.version), Some(1));
}

#[tokio::test]
async fn deleting_a_file_the_server_changed_meanwhile_restores_the_newer_version() {
    let mut env = env();
    env.write("a.txt", "one");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.fake.server_write("a.txt", "two", AGENT_B);
    std::fs::remove_file(env.path("a.txt")).unwrap();
    env.settle(deleted("a.txt"), Some(UID_A)).await;
    assert_eq!(env.read("a.txt"), "two");
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("two"));
}

#[tokio::test]
async fn a_directory_upload_goes_on_past_a_failing_file_and_reports_the_error() {
    let mut env = env();
    env.write("d/a.txt", "a");
    env.write("d/b.txt", "b");
    env.write("d/c.txt", "c");
    env.fake.st.lock().unwrap().put_error_path = Some(("d/b.txt".into(), Code::Unavailable));
    let err = env.syncer.upload("d", Some(UID_A)).await.unwrap_err();
    assert!(!err.is_refused(), "{err}");
    assert_eq!(env.fake.content("d/a.txt").as_deref(), Some("a"));
    assert_eq!(env.fake.content("d/b.txt"), None);
    assert_eq!(env.fake.content("d/c.txt").as_deref(), Some("c"));
}

#[tokio::test]
async fn a_directory_with_a_refused_and_a_transient_failure_reports_the_transient_one() {
    let mut env = env();
    env.write("d/a.txt", "a");
    env.write("d/b.txt", "b");
    env.fake.st.lock().unwrap().put_error_path = Some(("d/a.txt".into(), Code::InvalidArgument));
    env.fake.st.lock().unwrap().put_error = Some(Code::Unavailable);
    let err = env.syncer.upload("d", Some(UID_A)).await.unwrap_err();
    assert!(!err.is_refused(), "{err}");
}

#[tokio::test]
async fn a_refused_write_is_not_retried() {
    let mut env = env();
    env.write("big.txt", "x");
    env.fake.st.lock().unwrap().put_error = Some(Code::ResourceExhausted);
    env.settle(written("big.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.calls().len(), 1);
    assert_eq!(env.syncer.next_due(), None, "nothing is waiting to retry");
    env.flush(3_600_000).await;
    assert_eq!(env.fake.calls().len(), 1);
}

#[tokio::test]
async fn a_transient_failure_is_retried_after_five_seconds_then_ten() {
    let mut env = env();
    env.write("a.txt", "x");
    env.fake.st.lock().unwrap().put_error = Some(Code::DeadlineExceeded);
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.calls().len(), 1);
    env.flush(5_499).await;
    assert_eq!(env.fake.calls().len(), 1, "not before 5 s");
    env.flush(5_500).await;
    assert_eq!(env.fake.calls().len(), 2);
    env.flush(15_499).await;
    assert_eq!(env.fake.calls().len(), 2, "the second wait is 10 s");
    env.fake.st.lock().unwrap().put_error = None;
    env.flush(15_500).await;
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("x"));
}

#[tokio::test]
async fn an_event_that_used_up_its_retries_is_dropped_with_a_rescan_waiting() {
    let mut env = env();
    env.write("a.txt", "x");
    env.fake.st.lock().unwrap().put_error = Some(Code::Unavailable);
    env.settle(written("a.txt"), Some(UID_A)).await;
    while env.fake.calls().len() < 10 {
        let at = env.syncer.next_due().expect("a retry is waiting");
        env.syncer.flush_due(at).await;
    }
    let due = env.syncer.next_due().expect("a rescan is waiting");
    let waiting = env.syncer.debouncer.take_due(due);
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].event.change, FsChange::Rescan);
    env.fake.st.lock().unwrap().put_error = None;
    env.syncer.request_rescan(due);
    env.syncer.flush_due(due + DEBOUNCE).await;
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("x"));
}

#[tokio::test]
async fn a_delete_event_for_a_path_now_holding_a_hardlinked_file_is_not_sent() {
    // `ln -f other a.txt` unlinks the name and links it again: the watcher sees a delete and
    // no write. The path still holds a regular file, so the server copy must stay.
    let mut env = env();
    env.write("a.txt", "v1");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.fake.clear_calls();

    std::fs::hard_link(env.path("a.txt"), env.path("other.txt")).unwrap();
    env.settle(deleted("a.txt"), Some(UID_A)).await;

    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("v1"));
    assert_eq!(env.syncer.known("a.txt").unwrap().version, 1);
}

#[tokio::test]
async fn a_write_event_for_a_hardlinked_file_is_not_uploaded_and_is_kept_local() {
    let mut env = env();
    env.write("a.txt", "secret");
    std::fs::hard_link(env.path("a.txt"), env.path("other.txt")).unwrap();
    env.settle(written("a.txt"), Some(UID_A)).await;

    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
    assert!(env.syncer.known("a.txt").is_none());
    assert_eq!(env.syncer.kept_local["a.txt"], KeptLocal::MultiplyLinked);
}

#[tokio::test]
async fn a_hardlinked_file_is_uploaded_once_the_extra_link_is_gone() {
    let mut env = env();
    env.write("a.txt", "v1");
    std::fs::hard_link(env.path("a.txt"), env.path("other.txt")).unwrap();
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
    assert!(env.syncer.kept_local.contains_key("a.txt"));

    std::fs::remove_file(env.path("other.txt")).unwrap();
    env.settle(written("a.txt"), Some(UID_A)).await;

    assert_eq!(env.fake.content("a.txt").as_deref(), Some("v1"));
    assert_eq!(env.syncer.known("a.txt").unwrap().version, 1);
    assert!(env.syncer.kept_local.is_empty(), "the record is cleared");
}

#[tokio::test]
async fn a_directory_upload_skips_its_hardlinked_file_and_sends_the_others() {
    let mut env = env();
    env.write("d/linked.txt", "linked");
    env.write("d/plain.txt", "plain");
    std::fs::hard_link(env.path("d/linked.txt"), env.path("outside.txt")).unwrap();
    env.settle(written("d"), Some(UID_A)).await;

    assert_eq!(env.fake.paths(), ["d/plain.txt"]);
    assert_eq!(env.fake.content("d/plain.txt").as_deref(), Some("plain"));
    assert_eq!(
        env.syncer.kept_local["d/linked.txt"],
        KeptLocal::MultiplyLinked
    );
    assert!(
        !env.syncer.kept_local.contains_key("d"),
        "the directory is not marked: {:?}",
        env.syncer.kept_local
    );
}

#[tokio::test]
async fn removing_the_extra_link_clears_the_record_and_uploads_the_file() {
    let mut env = env();
    env.write("a.txt", "v1");
    std::fs::hard_link(env.path("a.txt"), env.path("other.txt")).unwrap();
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert_eq!(env.syncer.kept_local["a.txt"], KeptLocal::MultiplyLinked);

    // Only the other name's delete event arrives, not a write of `a.txt`.
    std::fs::remove_file(env.path("other.txt")).unwrap();
    env.settle(deleted("other.txt"), Some(UID_A)).await;

    assert_eq!(env.fake.content("a.txt").as_deref(), Some("v1"));
    assert!(
        env.syncer.kept_local.is_empty(),
        "{:?}",
        env.syncer.kept_local
    );
}

#[tokio::test]
async fn a_delete_event_keeps_the_record_while_the_file_still_has_two_links() {
    let mut env = env();
    env.write("a.txt", "v1");
    std::fs::hard_link(env.path("a.txt"), env.path("o1.txt")).unwrap();
    std::fs::hard_link(env.path("a.txt"), env.path("o2.txt")).unwrap();
    env.settle(written("a.txt"), Some(UID_A)).await;

    std::fs::remove_file(env.path("o1.txt")).unwrap();
    env.settle(deleted("o1.txt"), Some(UID_A)).await;

    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
    assert_eq!(env.syncer.kept_local["a.txt"], KeptLocal::MultiplyLinked);
}
