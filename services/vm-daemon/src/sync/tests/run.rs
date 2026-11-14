use super::safety::{setgid_refused, skip, SETGID_WHY};
use super::*;

#[tokio::test(start_paused = true)]
async fn run_pulls_on_start_then_uploads_debounced_local_writes_until_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    fake.server_write("welcome.txt", "hi", AGENT_B);
    let mut cfg = config(dir.path());
    cfg.debounce = Duration::from_millis(20);
    let s = syncer(cfg, &fake, Some(AGENT_A));

    let (tx, rx) = mpsc::channel(8);
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let task = tokio::spawn(s.run(rx, async move {
        let _ = stopped.await;
    }));

    std::fs::write(dir.path().join("shared/new.txt"), "fresh").unwrap();
    tx.send(FsEvent {
        change: written("new.txt"),
        uid: Some(UID_A),
    })
    .await
    .unwrap();
    for _ in 0..100 {
        if fake.content("new.txt").is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(fake.content("new.txt").as_deref(), Some("fresh"));
    assert_eq!(
        std::fs::read_to_string(dir.path().join("shared/welcome.txt")).unwrap(),
        "hi"
    );
    stop.send(()).unwrap();
    task.await.unwrap();
    let first_list = fake.calls().into_iter().find(|c| c.starts_with("list"));
    assert_eq!(first_list.as_deref(), Some("list "));
}

#[tokio::test]
async fn run_flushes_events_still_debouncing_when_the_source_closes() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    let s = syncer(config(dir.path()), &fake, Some(AGENT_A));
    std::fs::write(dir.path().join("shared/last.txt"), "bye").unwrap();
    let (tx, rx) = mpsc::channel(8);
    tx.send(FsEvent {
        change: written("last.txt"),
        uid: Some(UID_A),
    })
    .await
    .unwrap();
    drop(tx);
    s.run(rx, std::future::pending()).await;
    assert_eq!(fake.content("last.txt").as_deref(), Some("bye"));
}

/// Pulls `known.txt` (server version 1, also on disk), stops, lets `while_down` change the disk,
/// then runs a new daemon until its (closed) source ends. Returns the env and the calls.
async fn restarted(while_down: impl FnOnce(&Env)) -> (Env, Vec<String>) {
    let mut env = env();
    env.fake.server_write("known.txt", "v1", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("known.txt"), "v1");
    while_down(&env);
    env.fake.clear_calls();
    let s = syncer(config(env.dir.path()), &env.fake, Some(AGENT_A));
    let (_, rx) = mpsc::channel::<FsEvent>(1);
    s.run(rx, std::future::pending()).await;
    let calls = env.fake.calls();
    (env, calls)
}

fn first_list(calls: &[String]) -> usize {
    calls.iter().position(|c| c.starts_with("list")).unwrap()
}

#[tokio::test]
async fn a_file_written_while_down_is_uploaded_on_start_before_the_first_list() {
    let (env, calls) = restarted(|env| env.write("offline.txt", "new")).await;
    assert_eq!(env.fake.content("offline.txt").as_deref(), Some("new"));
    let commit = calls
        .iter()
        .position(|c| c.starts_with("commit offline.txt"))
        .unwrap();
    assert!(commit < first_list(&calls), "{calls:?}");
}

#[tokio::test]
async fn a_known_file_edited_while_down_is_uploaded_on_start_before_the_first_list() {
    let (env, calls) = restarted(|env| env.write("known.txt", "v2")).await;
    assert_eq!(env.fake.content("known.txt").as_deref(), Some("v2"));
    let commit = calls
        .iter()
        .position(|c| c.starts_with("commit known.txt"))
        .unwrap();
    assert!(commit < first_list(&calls), "{calls:?}");
}

#[tokio::test]
async fn an_unchanged_known_file_is_not_uploaded_again_on_start() {
    let (_env, calls) = restarted(|_| {}).await;
    assert!(calls.iter().all(|c| c.starts_with("list")), "{calls:?}");
}

#[tokio::test]
async fn a_known_file_missing_locally_is_not_deleted_on_the_server_by_the_start_rescan() {
    let (env, calls) = restarted(|env| std::fs::remove_file(env.path("known.txt")).unwrap()).await;
    assert!(!calls.iter().any(|c| c.starts_with("delete")), "{calls:?}");
    assert_eq!(env.fake.content("known.txt").as_deref(), Some("v1"));
}

#[tokio::test]
async fn a_rescan_event_uploads_a_file_whose_write_event_was_lost() {
    let mut env = env();
    env.write("d/lost.txt", "missed");
    env.write("d/.~lock.lost.txt#", "scratch");
    env.syncer.request_rescan(env.t0);
    env.syncer
        .request_rescan(env.t0 + Duration::from_millis(100));
    env.flush(499).await;
    assert!(
        env.fake.calls().is_empty(),
        "the rescan waits for the debounce window"
    );
    env.flush(500).await;
    assert_eq!(env.fake.content("d/lost.txt").as_deref(), Some("missed"));
    assert_eq!(env.fake.paths(), ["d/lost.txt"]);
    assert_eq!(
        env.fake.calls(),
        [
            format!("put d/lost.txt {AGENT_A}"),
            format!("commit d/lost.txt {AGENT_A}")
        ],
        "two requests, one rescan"
    );
    assert_eq!(env.syncer.next_due(), None);
}

#[test]
fn the_debouncer_keeps_one_rescan_apart_from_path_events() {
    let t0 = Instant::now();
    let mut d = Debouncer::new(DEBOUNCE);
    let rescan = || FsEvent {
        change: FsChange::Rescan,
        uid: None,
    };
    d.push(rescan(), t0);
    d.push(
        FsEvent {
            change: written(""),
            uid: None,
        },
        t0,
    );
    d.push(rescan(), t0 + DEBOUNCE);
    let due = d.take_due(t0 + DEBOUNCE);
    let changes: Vec<_> = due.iter().map(|d| d.event.change.clone()).collect();
    assert_eq!(changes, [FsChange::Rescan, written("")]);
    assert!(
        d.is_empty(),
        "the later request was covered by the waiting rescan"
    );
}

#[tokio::test]
async fn a_rescan_never_follows_symlinks_and_uploads_nothing_nobody_can_be_blamed_for() {
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.txt"), "secret").unwrap();
    let mut env = env();
    std::os::unix::fs::symlink(outside.path(), env.path("dir-link")).unwrap();
    std::os::unix::fs::symlink(outside.path().join("secret.txt"), env.path("file-link")).unwrap();
    env.syncer.rescan().await.unwrap();
    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());

    // Owned by the test's uid, which is no agent's, and no default agent to fall back to.
    env.write("orphan.txt", "x");
    let mut s = syncer(config(env.dir.path()), &env.fake, None);
    s.rescan().await.unwrap();
    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
}

#[tokio::test]
async fn a_file_that_fails_does_not_stop_the_rescan() {
    let mut env = env();
    env.write("a.txt", "too big for the quota");
    env.write("b.txt", "ok");
    env.fake.st.lock().unwrap().quota = Some(5);
    let err = env.syncer.rescan().await.unwrap_err();
    assert!(err.is_refused(), "{err}");
    assert_eq!(env.fake.paths(), ["b.txt"]);
}

#[tokio::test]
async fn a_fresh_disk_gets_the_server_files_back_and_deletes_nothing_on_the_server() {
    if setgid_refused() {
        skip(
            "a_fresh_disk_gets_the_server_files_back_and_deletes_nothing_on_the_server",
            SETGID_WHY,
        );
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    fake.server_write("a.txt", "one", AGENT_B);
    fake.server_write("d/b.txt", "two", AGENT_B);
    // A new shared dir and no state dir at all: what a replaced system disk starts with.
    assert!(!dir.path().join("state").exists());
    let s = syncer(config(dir.path()), &fake, Some(AGENT_A));
    let (_, rx) = mpsc::channel::<FsEvent>(1);
    s.run(rx, std::future::pending()).await;
    let shared = dir.path().join("shared");
    assert_eq!(
        std::fs::read_to_string(shared.join("a.txt")).unwrap(),
        "one"
    );
    assert_eq!(
        std::fs::read_to_string(shared.join("d/b.txt")).unwrap(),
        "two"
    );
    let calls = fake.calls();
    assert!(calls.iter().all(|c| c.starts_with("list")), "{calls:?}");
    assert_eq!(fake.paths(), ["a.txt", "d/b.txt"]);
}
