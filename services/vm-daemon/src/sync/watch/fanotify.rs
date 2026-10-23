use std::ffi::CString;
use std::io;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::unix::AsyncFd;
use tokio::time::Instant;

use super::{last_os_error, owned, rd_u16, rd_u64, rd_usize, read_fd, register, READ_BUF};
use crate::sync::{EventSource, FsEvent};

mod decode;

use decode::Decoder;
pub use decode::MovePairer;

const FAN_CLOEXEC: u32 = 0x1;
const FAN_NONBLOCK: u32 = 0x2;
const FAN_REPORT_FID: u32 = 0x200;
const FAN_REPORT_DFID_NAME: u32 = 0xC00;
const FAN_MARK_ADD: u32 = 0x1;
const FAN_MARK_FILESYSTEM: u32 = 0x100;
const FAN_CLOSE_WRITE: u64 = 0x8;
const FAN_MOVED_FROM: u64 = 0x40;
const FAN_MOVED_TO: u64 = 0x80;
const FAN_DELETE: u64 = 0x200;
const FAN_Q_OVERFLOW: u64 = 0x4000;
const FAN_ONDIR: u64 = 0x4000_0000;
const FAN_EVENT_INFO_TYPE_DFID_NAME: u8 = 2;
const FAN_META_LEN: usize = 24;

/// How long an unpaired "from" waits for its "to" in a later read before it counts as a delete.
const PAIR_WAIT: Duration = Duration::from_millis(200);

/// One fanotify event with its directory handle and entry name decoded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawFanEvent {
    /// `FAN_*` event mask.
    pub mask: u64,
    /// Process that caused the event.
    pub pid: i32,
    /// The directory's `struct file_handle` (`handle_bytes`, `handle_type`, opaque bytes).
    pub handle: Vec<u8>,
    /// Entry name inside that directory.
    pub name: String,
}

/// Decodes the events in one `read(2)` of a fanotify descriptor. A queue overflow comes out as
/// an event with `FAN_Q_OVERFLOW` in its mask and no handle or name; other records without a
/// directory handle and name are dropped.
#[must_use]
pub fn parse_fanotify(buf: &[u8]) -> Vec<RawFanEvent> {
    let mut out = Vec::new();
    let mut off = 0;
    while off + FAN_META_LEN <= buf.len() {
        let event_len = rd_usize(buf, off);
        if event_len < FAN_META_LEN || off + event_len > buf.len() {
            break;
        }
        let end = off + event_len;
        let mask = rd_u64(buf, off + 8);
        let pid = i32::from_ne_bytes([buf[off + 20], buf[off + 21], buf[off + 22], buf[off + 23]]);
        if mask & FAN_Q_OVERFLOW != 0 {
            let (handle, name) = (Vec::new(), String::new());
            out.push(RawFanEvent {
                mask,
                pid,
                handle,
                name,
            });
            off = end;
            continue;
        }
        let mut info = off + rd_u16(buf, off + 6);
        while info + 4 <= end {
            let len = rd_u16(buf, info + 2);
            if len < 4 || info + len > end {
                break;
            }
            if buf[info] == FAN_EVENT_INFO_TYPE_DFID_NAME {
                // header (4) + fsid (8) + file_handle { u32 bytes, i32 type, bytes } + name\0
                let h = info + 12;
                if h + 8 <= info + len {
                    let hend = h + 8 + rd_usize(buf, h);
                    if hend <= info + len {
                        let raw = &buf[hend..info + len];
                        let name_end = raw.iter().position(|b| *b == 0).unwrap_or(raw.len());
                        out.push(RawFanEvent {
                            mask,
                            pid,
                            handle: buf[h..hend].to_vec(),
                            name: String::from_utf8_lossy(&raw[..name_end]).into_owned(),
                        });
                    }
                }
            }
            info += len;
        }
        off = end;
    }
    out
}

/// Resolves a directory `struct file_handle` to its current path; `None` when it cannot be
/// opened or has been removed.
fn resolve_dir(mount_fd: RawFd, handle: &[u8]) -> Option<PathBuf> {
    if handle.len() < 8 {
        return None;
    }
    // SAFETY: `handle` is a complete `struct file_handle` copied from the kernel's event.
    let raw = unsafe {
        libc::syscall(
            libc::SYS_open_by_handle_at,
            mount_fd,
            handle.as_ptr(),
            libc::O_PATH | libc::O_CLOEXEC,
        )
    };
    let fd = owned(i32::try_from(raw).ok()?).ok()?;
    let mut st = std::mem::MaybeUninit::<libc::stat>::zeroed();
    // SAFETY: `st` points to writable memory of the right size; `fd` is live.
    if unsafe { libc::fstat(fd.as_raw_fd(), st.as_mut_ptr()) } < 0 {
        return None;
    }
    // SAFETY: fstat succeeded, so it initialised the struct.
    if unsafe { st.assume_init() }.st_nlink == 0 {
        return None;
    }
    std::fs::read_link(format!("/proc/self/fd/{}", fd.as_raw_fd())).ok()
}

/// Maps a directory handle to the directory's current path.
type Resolve = Box<dyn Fn(&[u8]) -> Option<PathBuf> + Send>;

/// fanotify-based [`EventSource`].
pub struct FanotifySource {
    fd: AsyncFd<OwnedFd>,
    resolve: Resolve,
    decoder: Decoder,
    /// When a pending "from" stops waiting for its "to".
    pair_deadline: Option<Instant>,
}

impl FanotifySource {
    /// Starts watching the filesystem that holds `root`.
    pub fn new(root: &Path) -> io::Result<Self> {
        let flags = FAN_CLOEXEC | FAN_NONBLOCK | FAN_REPORT_FID | FAN_REPORT_DFID_NAME;
        let open_flags = u32::try_from(libc::O_RDONLY | libc::O_LARGEFILE).unwrap_or(0);
        // SAFETY: plain syscall wrapper with integer arguments.
        let fd = owned(unsafe { libc::fanotify_init(flags, open_flags) })?;
        let path = CString::new(root.as_os_str().as_bytes())
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
        let mask = FAN_CLOSE_WRITE | FAN_MOVED_FROM | FAN_MOVED_TO | FAN_DELETE | FAN_ONDIR;
        // SAFETY: `path` is a valid NUL-terminated string that outlives the call.
        let rc = unsafe {
            libc::fanotify_mark(
                fd.as_raw_fd(),
                FAN_MARK_ADD | FAN_MARK_FILESYSTEM,
                mask,
                libc::AT_FDCWD,
                path.as_ptr(),
            )
        };
        if rc < 0 {
            return Err(last_os_error());
        }
        // SAFETY: `path` is a valid NUL-terminated string that outlives the call.
        let mount_fd =
            owned(unsafe { libc::open(path.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) })?;
        let resolve = Box::new(move |handle: &[u8]| resolve_dir(mount_fd.as_raw_fd(), handle));
        Self::from_parts(fd, root, resolve)
    }

    /// A source reading fanotify records from `fd`.
    fn from_parts(fd: OwnedFd, root: &Path, resolve: Resolve) -> io::Result<Self> {
        let own_pid = i32::try_from(std::process::id()).unwrap_or(-1);
        Ok(Self {
            fd: register(fd)?,
            resolve,
            decoder: Decoder::new(root, own_pid),
            pair_deadline: None,
        })
    }

    fn feed(&mut self, buf: &[u8]) {
        for raw in parse_fanotify(buf) {
            let dir = if raw.handle.is_empty() {
                None
            } else {
                (self.resolve)(&raw.handle)
            };
            self.decoder.translate(&raw, dir.as_deref());
        }
        let pending = self.decoder.has_pending_move();
        self.pair_deadline = pending.then(|| Instant::now() + PAIR_WAIT);
    }
}

#[async_trait]
impl EventSource for FanotifySource {
    async fn next(&mut self) -> Option<FsEvent> {
        let mut buf = vec![0u8; READ_BUF];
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
                    tracing::error!(error = %e, "fanotify descriptor failed");
                    return None;
                }
            };
            match guard.try_io(|fd| read_fd(fd.as_raw_fd(), &mut buf)) {
                Ok(Ok(0)) => {
                    tracing::error!("fanotify descriptor closed");
                    return None;
                }
                Ok(Ok(n)) => self.feed(&buf[..n]),
                Ok(Err(e)) => {
                    tracing::error!(error = %e, "fanotify read failed");
                    return None;
                }
                Err(_would_block) => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::assert_is_empty)]
    use super::*;
    use crate::sync::FsChange;

    /// Builds one fanotify record with a `DFID_NAME` info record.
    fn record(mask: u64, pid: i32, handle_data: &[u8], name: &str) -> Vec<u8> {
        let mut info = vec![FAN_EVENT_INFO_TYPE_DFID_NAME, 0, 0, 0];
        info.extend_from_slice(&[0u8; 8]); // fsid
        info.extend_from_slice(&u32::try_from(handle_data.len()).unwrap().to_ne_bytes());
        info.extend_from_slice(&1i32.to_ne_bytes());
        info.extend_from_slice(handle_data);
        info.extend_from_slice(name.as_bytes());
        info.push(0);
        while info.len() % 4 != 0 {
            info.push(0);
        }
        let info_len = u16::try_from(info.len()).unwrap();
        info[2..4].copy_from_slice(&info_len.to_ne_bytes());
        let event_len = u32::try_from(FAN_META_LEN + info.len()).unwrap();
        let mut ev = Vec::new();
        ev.extend_from_slice(&event_len.to_ne_bytes());
        ev.push(3); // vers
        ev.push(0);
        ev.extend_from_slice(&u16::try_from(FAN_META_LEN).unwrap().to_ne_bytes());
        ev.extend_from_slice(&mask.to_ne_bytes());
        ev.extend_from_slice(&(-1i32).to_ne_bytes()); // FAN_NOFD
        ev.extend_from_slice(&pid.to_ne_bytes());
        ev.extend_from_slice(&info);
        ev
    }

    #[test]
    fn parses_events_with_directory_handle_and_name() {
        let mut buf = record(FAN_CLOSE_WRITE, 42, &[1, 2, 3, 4], "notes.txt");
        buf.extend(record(FAN_DELETE, 43, &[9, 9], "old.txt"));
        let events = parse_fanotify(&buf);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].mask, FAN_CLOSE_WRITE);
        assert_eq!(events[0].pid, 42);
        assert_eq!(events[0].name, "notes.txt");
        assert_eq!(&events[0].handle[8..], &[1, 2, 3, 4]);
        assert_eq!(events[1].name, "old.txt");
        assert_eq!(events[1].pid, 43);
    }

    #[test]
    fn a_truncated_buffer_yields_the_complete_events_only() {
        let mut buf = record(FAN_CLOSE_WRITE, 1, &[1], "a");
        let second = record(FAN_CLOSE_WRITE, 2, &[1], "b");
        buf.extend(&second[..second.len() - 3]);
        assert_eq!(parse_fanotify(&buf).len(), 1);
        assert!(parse_fanotify(&[0u8; 5]).is_empty());
    }

    const PID: i32 = i32::MAX;

    #[test]
    fn an_overflow_record_parses_as_an_overflow_event() {
        let mut buf = Vec::new();
        buf.extend_from_slice(&u32::try_from(FAN_META_LEN).unwrap().to_ne_bytes());
        buf.extend_from_slice(&[3, 0]);
        buf.extend_from_slice(&u16::try_from(FAN_META_LEN).unwrap().to_ne_bytes());
        buf.extend_from_slice(&0x4000u64.to_ne_bytes());
        buf.extend_from_slice(&(-1i32).to_ne_bytes());
        buf.extend_from_slice(&0i32.to_ne_bytes());
        buf.extend(record(FAN_CLOSE_WRITE, 1, &[1], "after"));
        let events = parse_fanotify(&buf);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].mask & 0x4000, 0x4000);
        assert_eq!(events[1].name, "after");
    }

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

    /// A source on a pipe whose every directory handle resolves to `/shared/docs`.
    fn piped() -> (FanotifySource, OwnedFd) {
        let (rx, tx) = pipe();
        let resolve: Resolve = Box::new(|_| Some(PathBuf::from("/shared/docs")));
        let source = FanotifySource::from_parts(rx, Path::new("/shared"), resolve).unwrap();
        (source, tx)
    }

    #[tokio::test(start_paused = true)]
    async fn a_move_split_across_two_reads_is_one_move() {
        let (mut source, tx) = piped();
        send(&tx, &record(FAN_MOVED_FROM, PID, &[1], "a"));
        let later = async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            send(&tx, &record(FAN_MOVED_TO, PID, &[1], "b"));
        };
        let (ev, ()) = tokio::join!(source.next(), later);
        let (from, to) = ("docs/a".into(), "docs/b".into());
        assert_eq!(ev.unwrap().change, FsChange::Moved { from, to });
    }

    #[tokio::test(start_paused = true)]
    async fn an_unpaired_from_is_a_delete_after_the_pair_wait() {
        let (mut source, tx) = piped();
        send(&tx, &record(FAN_MOVED_FROM, PID, &[1], "a"));
        let start = Instant::now();
        let ev = source.next().await.unwrap();
        let path = "docs/a".into();
        assert_eq!(ev.change, FsChange::Deleted { path });
        assert_eq!(start.elapsed(), PAIR_WAIT);
    }
}
