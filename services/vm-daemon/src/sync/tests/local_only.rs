//! Why a file stayed on this VM only, and the rescan's count of uploads.

use super::*;

#[tokio::test(start_paused = true)]
async fn the_rescan_counts_as_uploaded_only_files_the_server_now_holds() {
    let mut env = env();
    env.write("big.txt", "too big for the quota");
    env.write("ok.txt", "ok");
    env.fake.st.lock().unwrap().quota = Some(5);
    let scanned = env.syncer.rescan_counted().await.unwrap();
    assert_eq!(scanned.uploaded, 1, "the refused file is not counted");
    assert!(scanned.error.is_some_and(|e| e.is_refused()));

    // Owned by the test's uid, which is no agent's, and no default agent to fall back to.
    env.write("orphan.txt", "x");
    let mut orphan = syncer(config(env.dir.path()), &env.fake, None);
    let scanned = orphan.rescan_counted().await.unwrap();
    assert_eq!(scanned.uploaded, 0, "nothing was uploaded: {scanned:?}");
    assert_eq!(env.fake.paths(), ["ok.txt"]);
}

fn listed(syncer: &Syncer) -> Vec<(String, LocalOnlyReason)> {
    let files = syncer.local_only().unwrap();
    files.into_iter().map(|f| (f.path, f.reason)).collect()
}

fn one(path: &str, reason: LocalOnlyReason) -> Vec<(String, LocalOnlyReason)> {
    vec![(path.into(), reason)]
}

#[tokio::test(start_paused = true)]
async fn a_write_still_debouncing_is_listed_as_pending() {
    let mut env = env();
    env.write("a.txt", "x");
    env.event(written("a.txt"), Some(UID_A), 0);
    assert_eq!(listed(&env.syncer), one("a.txt", LocalOnlyReason::Pending));
}

#[tokio::test(start_paused = true)]
async fn a_refused_write_is_listed_as_refused_with_its_code() {
    let mut env = env();
    env.write("big.txt", "x");
    env.fake.st.lock().unwrap().quota = Some(0);
    env.settle(written("big.txt"), Some(UID_A)).await;
    assert_eq!(
        listed(&env.syncer),
        one("big.txt", LocalOnlyReason::Refused)
    );
    let code = Some(Code::ResourceExhausted);
    assert_eq!(
        env.syncer.kept_local["big.txt"],
        KeptLocal::Refused { code }
    );
}

#[tokio::test(start_paused = true)]
async fn a_file_too_large_to_sync_is_listed_as_refused() {
    let mut env = env();
    let file = std::fs::File::create(env.path("huge.bin")).unwrap();
    file.set_len(MAX_FILE_BYTES + 1).unwrap();
    env.settle(written("huge.bin"), Some(UID_A)).await;
    assert!(env.fake.calls().is_empty());
    assert_eq!(
        listed(&env.syncer),
        one("huge.bin", LocalOnlyReason::Refused)
    );
}

#[tokio::test(start_paused = true)]
async fn a_write_nobody_can_be_blamed_for_is_listed_as_unattributable() {
    let env = env();
    let mut s = syncer(config(env.dir.path()), &env.fake, None);
    env.write("x.txt", "x");
    let event = FsEvent {
        change: written("x.txt"),
        uid: Some(0),
    };
    s.ingest(event, env.t0);
    s.flush_due(env.t0 + DEBOUNCE).await;
    assert_eq!(listed(&s), one("x.txt", LocalOnlyReason::Unattributable));
}

#[tokio::test(start_paused = true)]
async fn a_dropped_write_is_pending_while_its_rescan_waits_then_dropped() {
    let mut env = env();
    env.write("a.txt", "x");
    env.fake.st.lock().unwrap().put_error = Some(Code::Unavailable);
    env.settle(written("a.txt"), Some(UID_A)).await;
    while env.fake.calls().len() < 10 {
        let at = env.syncer.next_due().expect("a retry is waiting");
        env.syncer.flush_due(at).await;
    }
    assert_eq!(listed(&env.syncer), one("a.txt", LocalOnlyReason::Pending));
    assert_eq!(env.syncer.kept_local["a.txt"], KeptLocal::Dropped);
    let due = env.syncer.next_due().expect("a rescan is waiting");
    assert_eq!(env.syncer.debouncer.take_due(due).len(), 1);
    assert_eq!(listed(&env.syncer), one("a.txt", LocalOnlyReason::Dropped));
}

#[tokio::test(start_paused = true)]
async fn a_file_that_uploads_later_is_no_longer_listed() {
    let mut env = env();
    env.write("a.txt", "x");
    env.fake.st.lock().unwrap().quota = Some(0);
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert_eq!(listed(&env.syncer), one("a.txt", LocalOnlyReason::Refused));
    env.fake.st.lock().unwrap().quota = None;
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert_eq!(listed(&env.syncer), []);
    assert!(env.syncer.kept_local.is_empty(), "the record is cleared");
}

#[tokio::test(start_paused = true)]
async fn synced_and_ignored_files_are_never_listed() {
    let mut env = env();
    env.write("d/a.txt", "x");
    env.write("d/.~lock", "scratch");
    env.settle(written("d"), Some(UID_A)).await;
    env.fake.server_write("b.txt", "pulled", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("b.txt"), "pulled");
    assert_eq!(listed(&env.syncer), []);
    env.write("d/a.txt", "edited");
    assert_eq!(
        listed(&env.syncer),
        one("d/a.txt", LocalOnlyReason::Dropped)
    );
}

#[tokio::test(start_paused = true)]
async fn a_multiply_linked_file_is_listed_with_its_own_reason_until_the_link_is_gone() {
    let mut env = env();
    env.write("a.txt", "x");
    std::fs::hard_link(env.path("a.txt"), env.path("other.txt")).unwrap();
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert_eq!(
        listed(&env.syncer),
        [
            ("a.txt".to_string(), LocalOnlyReason::MultiplyLinked),
            ("other.txt".to_string(), LocalOnlyReason::MultiplyLinked),
        ]
    );

    // A waiting write still wins over the record.
    env.event(written("a.txt"), Some(UID_A), 0);
    assert_eq!(listed(&env.syncer)[0].1, LocalOnlyReason::Pending);
}

#[tokio::test(start_paused = true)]
async fn the_rescan_counts_a_multiply_linked_file_as_kept_local_and_records_it() {
    let mut env = env();
    env.write("a.txt", "x");
    env.write("ok.txt", "ok");
    std::fs::hard_link(env.path("a.txt"), env.path("other.txt")).unwrap();
    let scanned = env.syncer.rescan_counted().await.unwrap();
    assert_eq!(scanned.uploaded, 1, "{scanned:?}");
    assert_eq!(scanned.kept_local, 2, "both names of the file: {scanned:?}");
    assert_eq!(env.fake.paths(), ["ok.txt"]);
    assert_eq!(env.syncer.kept_local["a.txt"], KeptLocal::MultiplyLinked);

    std::fs::remove_file(env.path("other.txt")).unwrap();
    let scanned = env.syncer.rescan_counted().await.unwrap();
    assert_eq!(scanned.uploaded, 1, "{scanned:?}");
    assert!(
        env.syncer.kept_local.is_empty(),
        "{:?}",
        env.syncer.kept_local
    );
}
