//! The on-demand flush: what it drives at once, what it reports, and that it never hangs.

use super::*;
use crate::sync::flush::{self, FlushError, FlushReport, MAX_FLUSH_BUDGET};

const BUDGET: Duration = Duration::from_secs(20);

/// A syncer with no default agent: the rescan cannot attribute files the test uid owns, so only
/// an event naming an agent's uid uploads them.
fn unattributed(env: &Env) -> Syncer {
    syncer(config(env.dir.path()), &env.fake, None)
}

fn puts_of(fake: &Fake, path: &str) -> usize {
    let put = format!("put {path} ");
    fake.calls().iter().filter(|c| c.starts_with(&put)).count()
}

#[tokio::test(start_paused = true)]
async fn a_flush_uploads_a_debouncing_write_and_counts_what_stays_local_by_reason() {
    let env = env();
    env.fake.server_write("pulled.txt", "server", AGENT_B);
    let mut s = unattributed(&env);
    s.pull().await.unwrap();
    let huge = std::fs::File::create(env.path("huge.bin")).unwrap();
    huge.set_len(MAX_FILE_BYTES + 1).unwrap();
    env.write("orphan.txt", "nobody's");
    env.write("ok.txt", "agent a's");
    s.ingest(
        FsEvent {
            change: written("ok.txt"),
            uid: Some(UID_A),
        },
        Instant::now(),
    );
    let start = Instant::now();
    let report = s.flush_until(start + BUDGET).await.unwrap();
    let expected = FlushReport {
        uploaded: 1,
        refused: 1,
        unattributable: 1,
        ..FlushReport::default()
    };
    assert_eq!(report, expected, "the pulled file is no upload");
    assert_eq!(
        Instant::now(),
        start,
        "the debounce window was not waited out"
    );
    assert_eq!(env.fake.content("ok.txt").as_deref(), Some("agent a's"));
    assert_eq!(env.fake.paths(), ["ok.txt", "pulled.txt"]);
}

#[tokio::test(start_paused = true)]
async fn a_flush_retries_a_write_in_backoff_at_once_and_uploads_it_once_the_server_is_back() {
    let env = env();
    let mut s = unattributed(&env);
    env.write("a.txt", "x");
    env.fake.st.lock().unwrap().put_error = Some(Code::Unavailable);
    s.ingest(
        FsEvent {
            change: written("a.txt"),
            uid: Some(UID_A),
        },
        env.t0,
    );
    s.flush_due(env.t0 + DEBOUNCE).await;
    assert!(s.next_due().is_some_and(|at| at > env.t0 + RETRY_BASE));
    env.fake.st.lock().unwrap().put_error = None;
    let start = Instant::now();
    let report = s.flush_until(start + BUDGET).await.unwrap();
    assert_eq!(Instant::now(), start, "the backoff was not waited out");
    let uploaded = FlushReport {
        uploaded: 1,
        ..FlushReport::default()
    };
    assert_eq!(report, uploaded);
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("x"));
    assert_eq!(s.next_due(), None, "the retry was used, nothing waits");
}

#[tokio::test(start_paused = true)]
async fn a_flush_past_its_deadline_reports_the_write_pending_and_keeps_its_retry_budget() {
    let env = env();
    let mut s = unattributed(&env);
    env.write("a.txt", "x");
    env.fake.st.lock().unwrap().put_error = Some(Code::Unavailable);
    s.ingest(
        FsEvent {
            change: written("a.txt"),
            uid: Some(UID_A),
        },
        env.t0,
    );
    s.flush_due(env.t0 + DEBOUNCE).await;
    let start = Instant::now();
    let deadline = start + Duration::from_secs(2);
    let report = s.flush_until(deadline).await.unwrap();
    assert!(
        Instant::now() <= deadline,
        "the flush ended by its deadline"
    );
    let pending = FlushReport {
        pending: 1,
        ..FlushReport::default()
    };
    assert_eq!(report, pending);
    assert_eq!(puts_of(&env.fake, "a.txt"), 2, "one try by the flush");
    while let Some(at) = s.next_due() {
        s.flush_due(at).await;
    }
    assert_eq!(
        puts_of(&env.fake, "a.txt"),
        usize::from(MAX_ATTEMPTS),
        "the flush's try counted as one of the usual tries, no more and no fewer"
    );
}

/// How long the put of [`SLOW_PATH`] takes, longer than any flush budget below.
const SLOW_PUT: Duration = Duration::from_secs(5);
const SLOW_PATH: &str = "a.txt";
/// A flush stuck in a loop never lets virtual time pass, so its guard counts real time.
const HANG_GUARD: Duration = Duration::from_secs(10);

/// The fake server, with a put of [`SLOW_PATH`] that takes [`SLOW_PUT`] of virtual time.
struct Slow(Arc<Fake>);

#[async_trait]
impl SharedApi for Slow {
    async fn put(&self, req: PutSharedFileRequest) -> Result<PutSharedFileResponse, SyncError> {
        if req.path == SLOW_PATH {
            tokio::time::sleep(SLOW_PUT).await;
        }
        self.0.put(req).await
    }

    async fn commit(&self, req: CommitSharedFileRequest) -> Result<SharedFile, SyncError> {
        self.0.commit(req).await
    }

    async fn move_file(&self, req: MoveSharedFileRequest) -> Result<SharedFile, SyncError> {
        self.0.move_file(req).await
    }

    async fn delete(&self, req: DeleteSharedFileRequest) -> Result<(), SyncError> {
        self.0.delete(req).await
    }

    async fn list(
        &self,
        req: ListSharedChangesRequest,
    ) -> Result<ListSharedChangesResponse, SyncError> {
        self.0.list(req).await
    }
}

/// A syncer like [`syncer`] whose put of [`SLOW_PATH`] is slow.
fn slow_syncer(dir: &Path, fake: &Arc<Fake>, any: Option<&str>) -> Syncer {
    let agents = Arc::new(Agents {
        any: any.map(Into::into),
    });
    Syncer::new(
        config(dir),
        Arc::new(Slow(fake.clone())),
        fake.clone(),
        agents,
    )
}

/// Runs `test` on its own paused runtime and fails it when it has not ended within
/// [`HANG_GUARD`] of real time: a busy loop starves the paused clock, so no tokio timer fires.
fn ends_in_time(test: impl Future<Output = ()> + Send + 'static) {
    let (done, ended) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .start_paused(true)
            .build()
            .unwrap();
        rt.block_on(test);
        let _ = done.send(());
    });
    let outcome = ended.recv_timeout(HANG_GUARD);
    assert!(
        !matches!(outcome, Err(std::sync::mpsc::RecvTimeoutError::Timeout)),
        "the flush never returned"
    );
    outcome.expect("the test panicked");
}

/// A write of `path` by agent A.
fn by_a(path: &str) -> FsEvent {
    FsEvent {
        change: written(path),
        uid: Some(UID_A),
    }
}

#[test]
fn a_flush_whose_upload_runs_past_its_deadline_ends_and_leaves_the_rest_queued() {
    ends_in_time(async {
        let env = env();
        let mut s = slow_syncer(env.dir.path(), &env.fake, None);
        for path in [SLOW_PATH, "b.txt"] {
            env.write(path, "x");
            s.ingest(by_a(path), Instant::now());
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        let report = s.flush_until(deadline).await.unwrap();
        let expected = FlushReport {
            uploaded: 1,
            pending: 1,
            ..FlushReport::default()
        };
        assert_eq!(report, expected);
        assert_eq!(puts_of(&env.fake, "b.txt"), 0, "b.txt was not tried");
        s.flush_due(Instant::now()).await;
        assert_eq!(
            env.fake.content("b.txt").as_deref(),
            Some("x"),
            "sync goes on"
        );
    });
}

#[test]
fn a_flush_whose_rescan_ran_past_its_deadline_ends_with_an_overdue_event_queued() {
    ends_in_time(async {
        let env = env();
        let mut s = unattributed(&env);
        env.write("a.txt", "x");
        s.ingest(by_a("a.txt"), env.t0);
        tokio::time::advance(DEBOUNCE * 4).await;
        let report = s.flush_until(env.t0 + DEBOUNCE * 2).await.unwrap();
        let pending = FlushReport {
            pending: 1,
            ..FlushReport::default()
        };
        assert_eq!(report, pending);
        assert_eq!(puts_of(&env.fake, "a.txt"), 0, "no try was spent");
    });
}

#[test]
fn the_run_loop_goes_on_after_a_flush_that_ran_past_its_deadline() {
    ends_in_time(async {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("shared")).unwrap();
        let fake = Arc::new(Fake::default());
        let mut s = slow_syncer(dir.path(), &fake, Some(AGENT_A));
        let handle = s.flush_handle();
        let (tx, rx) = mpsc::channel::<FsEvent>(2);
        let task = tokio::spawn(s.run(rx, std::future::pending()));
        assert_eq!(handle.flush(BUDGET).await.unwrap(), FlushReport::default());
        for path in [SLOW_PATH, "b.txt"] {
            std::fs::write(dir.path().join("shared").join(path), "x").unwrap();
            tx.send(by_a(path)).await.unwrap();
        }
        tokio::task::yield_now().await;
        let late = handle.flush(Duration::from_secs(3)).await;
        assert!(matches!(late, Err(FlushError::TimedOut)), "{late:?}");
        let report = handle.flush(BUDGET).await.unwrap();
        assert_eq!(report.pending, 0, "{report:?}");
        assert_eq!(fake.content("b.txt").as_deref(), Some("x"));
        drop(tx);
        task.await.unwrap();
    });
}

#[tokio::test(start_paused = true)]
async fn the_run_loop_answers_a_flush_with_its_uploads_until_it_stops() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    let mut s = syncer(config(dir.path()), &fake, Some(AGENT_A));
    let handle = s.flush_handle();
    let (tx, rx) = mpsc::channel::<FsEvent>(1);
    let task = tokio::spawn(s.run(rx, std::future::pending()));
    // Answered once the start rescan and pull are done.
    assert_eq!(handle.flush(BUDGET).await.unwrap(), FlushReport::default());
    std::fs::write(dir.path().join("shared/unseen.txt"), "no event").unwrap();
    let report = handle.flush(BUDGET).await.unwrap();
    assert_eq!(report.uploaded, 1, "{report:?}");
    assert_eq!(fake.content("unseen.txt").as_deref(), Some("no event"));
    drop(tx);
    task.await.unwrap();
    let gone = handle.flush(BUDGET).await;
    assert!(matches!(gone, Err(FlushError::Unavailable)), "{gone:?}");
}

#[tokio::test(start_paused = true)]
async fn a_flush_nobody_answers_ends_at_its_budget_capped() {
    let (handle, _inbox) = flush::channel();
    let start = Instant::now();
    let answer = handle.flush(BUDGET).await;
    assert!(matches!(answer, Err(FlushError::TimedOut)), "{answer:?}");
    assert_eq!(Instant::now() - start, BUDGET);

    let start = Instant::now();
    let answer = handle.flush(Duration::MAX).await;
    assert!(matches!(answer, Err(FlushError::TimedOut)), "{answer:?}");
    assert_eq!(Instant::now() - start, MAX_FLUSH_BUDGET);
}

#[tokio::test(start_paused = true)]
async fn a_flush_without_a_syncer_is_unavailable_at_once() {
    let (handle, inbox) = flush::channel();
    drop(inbox);
    let answer = handle.flush(BUDGET).await;
    assert!(matches!(answer, Err(FlushError::Unavailable)), "{answer:?}");
}
