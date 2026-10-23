use std::ffi::CString;
use std::io;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::unix::AsyncFd;
use tokio::time::Instant;

use super::{last_os_error, owned, read_fd, register, READ_BUF};
use crate::sync::{safe_fs, EventSource, FsEvent};

mod decode;

use decode::Decoder;

/// How long an unpaired "from" waits for its "to" in a later read before it counts as a delete.
const PAIR_WAIT: Duration = Duration::from_millis(200);

const DIR_FLAGS: libc::c_int =
    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;

fn cstr(s: &[u8]) -> io::Result<CString> {
    CString::new(s).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))
}

/// Opens the directory `rel` (`""` for the root) one component at a time without following a
/// symlink.
fn open_dir(root: &Path, rel: &str) -> io::Result<OwnedFd> {
    let mut cur = safe_fs::open_root(root)?;
    for name in rel.split('/').filter(|n| !n.is_empty()) {
        if name == "." || name == ".." {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let c = cstr(name.as_bytes())?;
        // SAFETY: `c` is a valid NUL-terminated string and `cur` a live directory fd.
        cur = owned(unsafe { libc::openat(cur.as_raw_fd(), c.as_ptr(), DIR_FLAGS) })?;
    }
    Ok(cur)
}

/// Adds a watch on the directory `rel` under `root` to the inotify instance `fd`. No component
/// is followed if it is a symlink: the parent is opened through the no-follow walk and the
/// watch is added through that fd with `IN_DONT_FOLLOW | IN_ONLYDIR`, so a symlink in the last
/// component fails with `ENOTDIR`.
fn add_watch(fd: RawFd, root: &Path, rel: &str) -> io::Result<i32> {
    let mask = libc::IN_CLOSE_WRITE
        | libc::IN_MOVED_FROM
        | libc::IN_MOVED_TO
        | libc::IN_DELETE
        | libc::IN_CREATE
        | libc::IN_DONT_FOLLOW
        | libc::IN_ONLYDIR;
    let parent;
    let path = match rel.rsplit_once('/').unwrap_or(("", rel)) {
        (_, "") => cstr(root.as_os_str().as_bytes())?,
        (dir, name) => {
            parent = open_dir(root, dir)?;
            cstr(format!("/proc/self/fd/{}/{name}", parent.as_raw_fd()).as_bytes())?
        }
    };
    // SAFETY: `path` is a valid NUL-terminated string that outlives the call, and the parent fd
    // it names stays open until the call returns.
    let wd = unsafe { libc::inotify_add_watch(fd, path.as_ptr(), mask) };
    if wd < 0 {
        Err(last_os_error())
    } else {
        Ok(wd)
    }
}

/// inotify-based [`EventSource`] (fallback, attributes by file owner).
pub struct InotifySource {
    fd: AsyncFd<OwnedFd>,
    decoder: Decoder,
    /// When a pending "from" stops waiting for its "to".
    pair_deadline: Option<Instant>,
}

impl InotifySource {
    /// Watches `root` and every directory below it.
    pub fn new(root: &Path) -> io::Result<Self> {
        // SAFETY: plain syscall wrapper with integer arguments.
        let fd = owned(unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) })?;
        let mut decoder = Decoder::new(root);
        decoder.add_tree(fd.as_raw_fd(), "")?;
        Self::from_parts(fd, decoder)
    }

    fn from_parts(fd: OwnedFd, decoder: Decoder) -> io::Result<Self> {
        Ok(Self {
            fd: register(fd)?,
            decoder,
            pair_deadline: None,
        })
    }
}

#[async_trait]
impl EventSource for InotifySource {
    async fn next(&mut self) -> Option<FsEvent> {
        let mut buf = vec![0u8; READ_BUF];
        let raw_fd = self.fd.as_raw_fd();
        loop {
            if let Some(ev) = self.decoder.pop() {
                return Some(ev);
            }
            let ready = if self.decoder.has_pending_move() {
                let at = self
                    .pair_deadline
                    .unwrap_or_else(|| Instant::now() + PAIR_WAIT);
                match tokio::time::timeout_at(at, self.fd.readable()).await {
                    Ok(ready) => ready,
                    Err(_elapsed) => {
                        self.pair_deadline = None;
                        self.decoder.flush_move();
                        continue;
                    }
                }
            } else {
                self.fd.readable().await
            };
            let mut guard = match ready {
                Ok(g) => g,
                Err(e) => {
                    tracing::error!(error = %e, "inotify descriptor failed");
                    return None;
                }
            };
            match guard.try_io(|fd| read_fd(fd.as_raw_fd(), &mut buf)) {
                Ok(Ok(0)) => {
                    tracing::error!("inotify descriptor closed");
                    return None;
                }
                Ok(Ok(n)) => {
                    self.decoder.feed(raw_fd, &buf[..n]);
                    let pending = self.decoder.has_pending_move();
                    self.pair_deadline = pending.then(|| Instant::now() + PAIR_WAIT);
                }
                Ok(Err(e)) => {
                    tracing::error!(error = %e, "inotify read failed");
                    return None;
                }
                Err(_would_block) => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::decode::tests::{decoder_with_docs, event};
    use super::*;
    use crate::sync::FsChange;

    fn pipe() -> (OwnedFd, OwnedFd) {
        let mut fds = [0; 2];
        // SAFETY: `fds` has room for the two descriptors.
        let rc = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_NONBLOCK | libc::O_CLOEXEC) };
        assert_eq!(rc, 0);
        (owned(fds[0]).unwrap(), owned(fds[1]).unwrap())
    }

    fn send(fd: &OwnedFd, bytes: &[u8]) {
        // SAFETY: `bytes` is a valid readable slice of the length passed.
        let n = unsafe { libc::write(fd.as_raw_fd(), bytes.as_ptr().cast(), bytes.len()) };
        assert_eq!(usize::try_from(n).unwrap(), bytes.len());
    }

    #[tokio::test(start_paused = true)]
    async fn a_move_split_across_two_reads_is_one_move_and_a_lone_from_a_later_delete() {
        let (rx, tx) = pipe();
        let mut source = InotifySource::from_parts(rx, decoder_with_docs()).unwrap();
        send(&tx, &event(1, libc::IN_MOVED_FROM, 5, "a"));
        let later = async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            send(&tx, &event(1, libc::IN_MOVED_TO, 5, "b"));
        };
        let (ev, ()) = tokio::join!(source.next(), later);
        let (from, to) = ("docs/a".into(), "docs/b".into());
        assert_eq!(ev.unwrap().change, FsChange::Moved { from, to });

        send(&tx, &event(1, libc::IN_MOVED_FROM, 6, "c"));
        let start = Instant::now();
        let ev = source.next().await.unwrap();
        let path = "docs/c".into();
        assert_eq!(ev.change, FsChange::Deleted { path });
        assert_eq!(start.elapsed(), PAIR_WAIT);
    }

    #[test]
    fn watches_are_added_without_following_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("a/b")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("a"), dir.path().join("link")).unwrap();
        // SAFETY: plain syscall wrapper with integer arguments.
        let fd = owned(unsafe { libc::inotify_init1(libc::IN_CLOEXEC) }).unwrap();
        let fd = fd.as_raw_fd();
        assert!(add_watch(fd, dir.path(), "").is_ok());
        assert!(add_watch(fd, dir.path(), "a/b").is_ok());
        let last = add_watch(fd, dir.path(), "link").unwrap_err();
        assert_eq!(last.raw_os_error(), Some(libc::ENOTDIR));
        assert!(add_watch(fd, dir.path(), "link/b").is_err());
    }

    #[tokio::test]
    async fn a_new_subdirectory_is_watched_through_the_kernel() {
        let dir = tempfile::tempdir().unwrap();
        let mut source = InotifySource::new(dir.path()).unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub/f"), b"x").unwrap();
        let ev = tokio::time::timeout(Duration::from_secs(5), source.next())
            .await
            .unwrap()
            .unwrap();
        let path = "sub/f".into();
        assert_eq!(ev.change, FsChange::Written { path });
        assert!(ev.uid.is_some());
    }
}
