//! Kernel event sources for `/shared`.
//!
//! - [`FanotifySource`] (preferred): one fanotify group on the filesystem holding `/shared`,
//!   created with `FAN_REPORT_FID | FAN_REPORT_DFID_NAME`, listening for `FAN_CLOSE_WRITE`,
//!   `FAN_MOVED_FROM`, `FAN_MOVED_TO` and `FAN_DELETE`. The writer is the event's pid, mapped to
//!   its real uid through `/proc/<pid>/status`, so a file several agents touch is attributed to
//!   whoever wrote it last. Needs `CAP_SYS_ADMIN` and `CAP_DAC_READ_SEARCH` (the daemon runs as
//!   root) and a kernel of 5.9 or newer. In disk mode `/shared` is a bind of the shared disk's files
//!   directory, and that disk holds only the shared files and the sync's state, so a filesystem
//!   mark sees nothing else.
//! - [`InotifySource`] (fallback when fanotify is refused): recursive inotify watches. inotify
//!   reports no writer, so the event is attributed to the **owner of the file** (the agent that
//!   created it); deletions have no owner left and are attributed to the daemon's default agent.
//!   A root or non-agent owner, or a deletion, inside `agents/<id>/` is credited to agent `<id>`
//!   instead when it has a user on this VM (see the syncer's attribution).
//!
//! Events caused by the daemon itself (its pid) are dropped by the fanotify source; the inotify
//! source cannot tell, and relies on the syncer ignoring content it already knows.
//!
//! Whenever a source may have missed events (a queue overflow, a watch it could not add, a
//! reopened source) it yields [`FsChange::Rescan`]. [`open`] wraps the source in [`Reopening`],
//! so the stream only ends with the daemon.

#![allow(clippy::single_match_else)]

use std::io;
use std::os::fd::{FromRawFd, OwnedFd, RawFd};
use std::path::Path;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::unix::AsyncFd;
use tokio::time::Instant;

use super::{safe_fs, EventSource, FsChange, FsEvent, SyncHealth};

mod fanotify;
mod inotify;

pub use fanotify::{parse_fanotify, FanotifySource, MovePairer, RawFanEvent};
pub use inotify::InotifySource;

const READ_BUF: usize = 64 * 1024;

fn rd_u16(b: &[u8], off: usize) -> usize {
    usize::from(u16::from_ne_bytes([b[off], b[off + 1]]))
}

fn rd_u32(b: &[u8], off: usize) -> u32 {
    u32::from_ne_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

fn rd_usize(b: &[u8], off: usize) -> usize {
    usize::try_from(rd_u32(b, off)).unwrap_or(usize::MAX)
}

fn rd_u64(b: &[u8], off: usize) -> u64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[off..off + 8]);
    u64::from_ne_bytes(a)
}

/// Real uid of a process, from `/proc/<pid>/status`.
fn uid_of_pid(pid: i32) -> Option<u32> {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    status
        .lines()
        .find_map(|l| l.strip_prefix("Uid:"))
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|u| u.parse().ok())
}

/// Owner uid of `rel` under `root`, looked up without following a symlink.
fn owner_of(root: &Path, rel: &str) -> Option<u32> {
    safe_fs::open_read(root, rel).ok().flatten().map(|o| o.uid)
}

fn join_rel(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

fn last_os_error() -> io::Error {
    io::Error::last_os_error()
}

fn owned(fd: i32) -> io::Result<OwnedFd> {
    if fd < 0 {
        Err(last_os_error())
    } else {
        // SAFETY: `fd` is a fresh descriptor returned by the kernel and owned by nobody else.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }
}

fn register(fd: OwnedFd) -> io::Result<AsyncFd<OwnedFd>> {
    // SAFETY: `OwnedFd` keeps the descriptor open, and valid, for the `AsyncFd`'s whole life.
    unsafe { AsyncFd::register(fd) }.map_err(|e| e.into_parts().1)
}

fn read_fd(fd: RawFd, buf: &mut [u8]) -> io::Result<usize> {
    // SAFETY: `buf` is a valid writable slice of the length passed.
    let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
    usize::try_from(n).map_err(|_| last_os_error())
}

/// Opens the best available source for `root`, reopened whenever it ends (see [`Reopening`]).
/// While it is down, `health` says so.
pub fn open(root: &Path, health: SyncHealth) -> io::Result<Box<dyn EventSource>> {
    let root = root.to_path_buf();
    let source = Reopening::new(Box::new(move || open_once(&root)))?;
    Ok(Box::new(source.with_health(health)))
}

/// Opens the best available source for `root`: fanotify, else inotify (with a warning).
fn open_once(root: &Path) -> io::Result<Box<dyn EventSource>> {
    match FanotifySource::new(root) {
        Ok(source) => Ok(Box::new(source)),
        Err(e) => {
            tracing::warn!(error = %e, "fanotify unavailable: falling back to inotify with file-owner attribution");
            Ok(Box::new(InotifySource::new(root)?))
        }
    }
}

const REOPEN_FIRST: Duration = Duration::from_secs(1);
const REOPEN_MAX: Duration = Duration::from_secs(60);

/// Makes a fresh event source.
pub type Opener = Box<dyn FnMut() -> io::Result<Box<dyn EventSource>> + Send>;

/// An [`EventSource`] that does not end: when the inner source ends (a read error), it is
/// reopened after 1 s, doubling up to 60 s while opening fails or the new source ends before
/// yielding anything, and a [`FsChange::Rescan`] comes before the new source's events, since
/// whatever happened in between was missed. Cancel-safe: the retry time is kept across calls.
pub struct Reopening {
    open: Opener,
    inner: Option<Box<dyn EventSource>>,
    backoff: Duration,
    retry_at: Option<Instant>,
    health: SyncHealth,
}

impl Reopening {
    /// Opens the first source with `open`.
    ///
    /// # Errors
    /// The first open's error.
    pub fn new(mut open: Opener) -> io::Result<Self> {
        let inner = open()?;
        Ok(Self {
            open,
            inner: Some(inner),
            backoff: REOPEN_FIRST,
            retry_at: None,
            health: SyncHealth::default(),
        })
    }

    /// This source telling `health` while it is down (ended and not yet reopened).
    #[must_use]
    pub fn with_health(mut self, health: SyncHealth) -> Self {
        self.health = health;
        self
    }

    fn back_off(&mut self) {
        self.backoff = (self.backoff * 2).min(REOPEN_MAX);
    }
}

#[async_trait]
impl EventSource for Reopening {
    async fn next(&mut self) -> Option<FsEvent> {
        loop {
            if let Some(inner) = self.inner.as_mut() {
                if let Some(ev) = inner.next().await {
                    self.backoff = REOPEN_FIRST;
                    return Some(ev);
                }
                tracing::error!(retry_in = ?self.backoff, "/shared watcher ended: reopening it");
                self.inner = None;
                self.health.watcher_down(Instant::now());
                self.retry_at = Some(Instant::now() + self.backoff);
            }
            let at = *self
                .retry_at
                .get_or_insert_with(|| Instant::now() + REOPEN_FIRST);
            tokio::time::sleep_until(at).await;
            match (self.open)() {
                Ok(inner) => {
                    self.inner = Some(inner);
                    self.health.watcher_up();
                    self.back_off();
                    self.retry_at = None;
                    let change = FsChange::Rescan;
                    return Some(FsEvent { change, uid: None });
                }
                Err(e) => {
                    self.back_off();
                    self.retry_at = Some(Instant::now() + self.backoff);
                    tracing::error!(error = %e, retry_in = ?self.backoff, "cannot reopen the /shared watcher");
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;

    use tokio::sync::mpsc;

    use super::super::health::WATCHER_DOWN_AFTER;
    use super::*;

    fn written(path: &str) -> FsEvent {
        let change = FsChange::Written { path: path.into() };
        FsEvent { change, uid: None }
    }

    /// A source that yields `events` and then ends.
    fn ending(events: &[FsEvent]) -> Box<dyn EventSource> {
        let (tx, rx) = mpsc::channel(8);
        for ev in events {
            tx.try_send(ev.clone()).unwrap();
        }
        Box::new(rx)
    }

    /// An opener that hands out `results` in order, then fails.
    fn opener(results: Vec<io::Result<Box<dyn EventSource>>>) -> Opener {
        let mut results = VecDeque::from(results);
        Box::new(move || {
            results
                .pop_front()
                .unwrap_or_else(|| Err(io::Error::other("no more sources")))
        })
    }

    #[tokio::test(start_paused = true)]
    async fn a_source_that_ends_is_reopened_and_a_rescan_comes_first() {
        let (tx, rx) = mpsc::channel(8);
        tx.send(written("b")).await.unwrap();
        let second: Box<dyn EventSource> = Box::new(rx);
        let first = ending(&[written("a")]);
        let mut source = Reopening::new(opener(vec![Ok(first), Ok(second)])).unwrap();
        let start = Instant::now();
        assert_eq!(source.next().await, Some(written("a")));
        let rescan = source.next().await.unwrap();
        assert_eq!(rescan.change, FsChange::Rescan);
        assert_eq!(start.elapsed(), REOPEN_FIRST);
        assert_eq!(source.next().await, Some(written("b")));
        drop(tx);
    }

    #[tokio::test(start_paused = true)]
    async fn failed_reopens_back_off_and_the_source_never_ends() {
        let (_tx, rx) = mpsc::channel(8);
        let results = vec![
            Ok(ending(&[])),
            Err(io::Error::other("busy")),
            Err(io::Error::other("busy")),
            Ok(Box::new(rx) as Box<dyn EventSource>),
        ];
        let mut source = Reopening::new(opener(results)).unwrap();
        let start = Instant::now();
        assert_eq!(source.next().await.unwrap().change, FsChange::Rescan);
        assert_eq!(start.elapsed(), Duration::from_secs(1 + 2 + 4));
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancelled_wait_keeps_its_retry_time() {
        let (_tx, rx) = mpsc::channel(8);
        let second: Box<dyn EventSource> = Box::new(rx);
        let mut source = Reopening::new(opener(vec![Ok(ending(&[])), Ok(second)])).unwrap();
        let start = Instant::now();
        let step = Duration::from_millis(400);
        let mut got = None;
        for _ in 0..10 {
            if let Ok(Some(ev)) = tokio::time::timeout(step, source.next()).await {
                got = Some(ev);
                break;
            }
        }
        assert_eq!(got.unwrap().change, FsChange::Rescan);
        assert_eq!(start.elapsed(), REOPEN_FIRST);
    }

    #[tokio::test(start_paused = true)]
    async fn a_watcher_that_stays_down_is_reported_and_one_that_reopens_is_not() {
        let health = SyncHealth::default();
        health.running(Instant::now());
        let opened = vec![Ok(ending(&[])), Err(io::Error::other("busy"))];
        let mut source = Reopening::new(opener(opened))
            .unwrap()
            .with_health(health.clone());
        // Every reopen fails from here on, so `next` never returns: look in while it waits.
        let waited =
            tokio::time::timeout(WATCHER_DOWN_AFTER + Duration::from_secs(1), source.next());
        assert!(waited.await.is_err());
        let problem = health.problem().expect("the watcher stayed down");
        assert!(problem.contains("watcher down"), "{problem}");

        let (_tx, rx) = mpsc::channel(8);
        let second: Box<dyn EventSource> = Box::new(rx);
        let health = SyncHealth::default();
        health.running(Instant::now());
        let mut source = Reopening::new(opener(vec![Ok(ending(&[])), Ok(second)]))
            .unwrap()
            .with_health(health.clone());
        assert_eq!(source.next().await.unwrap().change, FsChange::Rescan);
        health.pull_ok(Instant::now());
        tokio::time::sleep(WATCHER_DOWN_AFTER * 2).await;
        health.pull_ok(Instant::now());
        assert_eq!(health.problem(), None);
    }

    #[test]
    fn the_owner_is_never_looked_up_through_a_symlink() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("real")).unwrap();
        std::fs::write(dir.path().join("real/f"), b"x").unwrap();
        std::os::unix::fs::symlink(dir.path().join("real"), dir.path().join("link")).unwrap();
        assert!(owner_of(dir.path(), "real/f").is_some());
        assert_eq!(owner_of(dir.path(), "link/f"), None);
    }
}
