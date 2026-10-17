//! Kernel event sources for `/shared`.
//!
//! - [`FanotifySource`] (preferred): one fanotify group on the filesystem holding `/shared`,
//!   created with `FAN_REPORT_FID | FAN_REPORT_DFID_NAME`, listening for `FAN_CLOSE_WRITE`,
//!   `FAN_MOVED_FROM`, `FAN_MOVED_TO` and `FAN_DELETE`. The writer is the event's pid, mapped to
//!   its real uid through `/proc/<pid>/status`, so a file several agents touch is attributed to
//!   whoever wrote it last. Needs `CAP_SYS_ADMIN` and `CAP_DAC_READ_SEARCH` (the daemon runs as
//!   root) and a kernel of 5.9 or newer. `/shared` is a volume of its own, so a filesystem mark
//!   sees nothing else.
//! - [`InotifySource`] (fallback when fanotify is refused): recursive inotify watches. inotify
//!   reports no writer, so the event is attributed to the **owner of the file** (the agent that
//!   created it); deletions have no owner left and are attributed to the daemon's default agent.
//!
//! Events caused by the daemon itself (its pid) are dropped by the fanotify source; the inotify
//! source cannot tell, and relies on the syncer ignoring content it already knows.

#![allow(clippy::single_match_else)]

use std::collections::{HashMap, VecDeque};
use std::ffi::CString;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use tokio::io::unix::AsyncFd;

use super::{EventSource, FsChange, FsEvent};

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
const FAN_ONDIR: u64 = 0x4000_0000;
const FAN_EVENT_INFO_TYPE_DFID_NAME: u8 = 2;
const FAN_META_LEN: usize = 24;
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

/// Decodes the events in one `read(2)` of a fanotify descriptor; records without a directory
/// handle and name are dropped.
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

/// Joins a `rename(2)` seen as separate "from" and "to" events (fanotify carries no cookie) by
/// adjacency: the kernel queues both back to back. A "from" with no "to" in the same read is a
/// move out of `/shared`, that is, a deletion.
#[derive(Debug, Default)]
pub struct MovePairer {
    from: Option<(String, Option<u32>)>,
}

impl MovePairer {
    /// Events to emit now for an entry that left `path`.
    pub fn moved_from(&mut self, path: String, uid: Option<u32>) -> Vec<FsEvent> {
        let out = self.flush();
        self.from = Some((path, uid));
        out
    }

    /// Events to emit now for an entry that arrived at `path`.
    pub fn moved_to(&mut self, path: String, uid: Option<u32>) -> Vec<FsEvent> {
        let change = match self.from.take() {
            Some((from, _)) => FsChange::Moved { from, to: path },
            None => FsChange::Written { path },
        };
        vec![FsEvent { change, uid }]
    }

    /// Emits an unpaired "from" as a deletion.
    pub fn flush(&mut self) -> Vec<FsEvent> {
        self.from
            .take()
            .map(|(path, uid)| FsEvent {
                change: FsChange::Deleted { path },
                uid,
            })
            .into_iter()
            .collect()
    }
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

fn owner_of(path: &Path) -> Option<u32> {
    std::fs::symlink_metadata(path).ok().map(|m| m.uid())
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

/// Resolves a directory `struct file_handle` to its current path.
fn resolve_dir(mount_fd: RawFd, handle: &[u8]) -> Option<PathBuf> {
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
    std::fs::read_link(format!("/proc/self/fd/{}", fd.as_raw_fd())).ok()
}

/// fanotify-based [`EventSource`].
pub struct FanotifySource {
    fd: AsyncFd<OwnedFd>,
    mount_fd: OwnedFd,
    root: PathBuf,
    own_pid: i32,
    pairer: MovePairer,
    queue: VecDeque<FsEvent>,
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
        Ok(Self {
            fd: register(fd)?,
            mount_fd,
            root: root.to_path_buf(),
            own_pid: i32::try_from(std::process::id()).unwrap_or(-1),
            pairer: MovePairer::default(),
            queue: VecDeque::new(),
        })
    }

    fn translate(&mut self, raw: &RawFanEvent) {
        if raw.pid == self.own_pid {
            return;
        }
        let Some(dir) = resolve_dir(self.mount_fd.as_raw_fd(), &raw.handle) else {
            return;
        };
        let Ok(rel_dir) = dir.strip_prefix(&self.root) else {
            return;
        };
        let path = join_rel(&rel_dir.to_string_lossy(), &raw.name);
        let abs = self.root.join(&path);
        let writer = uid_of_pid(raw.pid);
        let is_dir = raw.mask & FAN_ONDIR != 0;
        let events = if raw.mask & FAN_MOVED_FROM != 0 {
            self.pairer.moved_from(path, writer)
        } else if raw.mask & FAN_MOVED_TO != 0 {
            let uid = writer.or_else(|| owner_of(&abs));
            self.pairer.moved_to(path, uid)
        } else if raw.mask & FAN_DELETE != 0 {
            let mut out = self.pairer.flush();
            out.push(FsEvent {
                change: FsChange::Deleted { path },
                uid: writer,
            });
            out
        } else if raw.mask & FAN_CLOSE_WRITE != 0 && !is_dir {
            let uid = writer.or_else(|| owner_of(&abs));
            let mut out = self.pairer.flush();
            out.push(FsEvent {
                change: FsChange::Written { path },
                uid,
            });
            out
        } else {
            Vec::new()
        };
        self.queue.extend(events);
    }
}

#[async_trait]
impl EventSource for FanotifySource {
    async fn next(&mut self) -> Option<FsEvent> {
        let mut buf = vec![0u8; READ_BUF];
        loop {
            if let Some(ev) = self.queue.pop_front() {
                return Some(ev);
            }
            let mut guard = match self.fd.readable().await {
                Ok(g) => g,
                Err(e) => {
                    tracing::error!(error = %e, "fanotify descriptor failed");
                    return None;
                }
            };
            match guard.try_io(|fd| read_fd(fd.as_raw_fd(), &mut buf)) {
                Ok(Ok(n)) => {
                    for raw in parse_fanotify(&buf[..n]) {
                        self.translate(&raw);
                    }
                    let tail = self.pairer.flush();
                    self.queue.extend(tail);
                }
                Ok(Err(e)) => {
                    tracing::error!(error = %e, "fanotify read failed");
                    return None;
                }
                Err(_would_block) => {}
            }
        }
    }
}

const IN_ISDIR: u32 = 0x4000_0000;
const IN_Q_OVERFLOW: u32 = 0x4000;
const IN_HEADER: usize = 16;

/// inotify-based [`EventSource`] (fallback, attributes by file owner).
pub struct InotifySource {
    fd: AsyncFd<OwnedFd>,
    root: PathBuf,
    /// Watch descriptor to the watched directory, relative to `root` ("" is the root).
    dirs: HashMap<i32, String>,
    from_cookies: HashMap<u32, String>,
    queue: VecDeque<FsEvent>,
}

impl InotifySource {
    /// Watches `root` and every directory below it.
    pub fn new(root: &Path) -> io::Result<Self> {
        // SAFETY: plain syscall wrapper with integer arguments.
        let fd = owned(unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) })?;
        let mut me = Self {
            fd: register(fd)?,
            root: root.to_path_buf(),
            dirs: HashMap::new(),
            from_cookies: HashMap::new(),
            queue: VecDeque::new(),
        };
        me.add_tree("")?;
        Ok(me)
    }

    /// Watches `rel_dir` and its subdirectories; returns the files already inside.
    fn add_tree(&mut self, rel_dir: &str) -> io::Result<Vec<String>> {
        let abs = if rel_dir.is_empty() {
            self.root.clone()
        } else {
            self.root.join(rel_dir)
        };
        let path = CString::new(abs.as_os_str().as_bytes())
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
        let mask = libc::IN_CLOSE_WRITE
            | libc::IN_MOVED_FROM
            | libc::IN_MOVED_TO
            | libc::IN_DELETE
            | libc::IN_CREATE;
        // SAFETY: `path` is a valid NUL-terminated string that outlives the call.
        let wd = unsafe { libc::inotify_add_watch(self.fd.as_raw_fd(), path.as_ptr(), mask) };
        if wd < 0 {
            return Err(last_os_error());
        }
        self.dirs.insert(wd, rel_dir.to_string());
        let mut files = Vec::new();
        for entry in std::fs::read_dir(&abs)? {
            let Ok(entry) = entry else { continue };
            let rel = join_rel(rel_dir, &entry.file_name().to_string_lossy());
            match entry.file_type() {
                Ok(t) if t.is_dir() => files.extend(self.add_tree(&rel)?),
                Ok(t) if t.is_file() => files.push(rel),
                _ => {}
            }
        }
        Ok(files)
    }

    /// Re-points the watches below a renamed directory.
    fn rename_dir(&mut self, from: &str, to: &str) {
        for dir in self.dirs.values_mut() {
            if dir == from {
                *dir = to.to_string();
            } else if let Some(rest) = dir.strip_prefix(&format!("{from}/")) {
                *dir = format!("{to}/{rest}");
            }
        }
    }

    fn written(&mut self, path: String) {
        let uid = owner_of(&self.root.join(&path));
        self.queue.push_back(FsEvent {
            change: FsChange::Written { path },
            uid,
        });
    }

    fn translate(&mut self, buf: &[u8]) {
        let mut off = 0;
        while off + IN_HEADER <= buf.len() {
            let wd = i32::from_ne_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]);
            let mask = rd_u32(buf, off + 4);
            let cookie = rd_u32(buf, off + 8);
            let len = rd_usize(buf, off + 12);
            let end = (off + IN_HEADER + len).min(buf.len());
            let raw = &buf[off + IN_HEADER..end];
            let name = String::from_utf8_lossy(
                &raw[..raw.iter().position(|b| *b == 0).unwrap_or(raw.len())],
            )
            .into_owned();
            off = end;
            if mask & IN_Q_OVERFLOW != 0 {
                tracing::warn!("inotify queue overflowed: some /shared changes were missed");
                continue;
            }
            let Some(dir) = self.dirs.get(&wd).cloned() else {
                continue;
            };
            self.dispatch(mask, cookie, join_rel(&dir, &name));
        }
        for (_, path) in std::mem::take(&mut self.from_cookies) {
            self.queue.push_back(FsEvent {
                change: FsChange::Deleted { path },
                uid: None,
            });
        }
    }

    fn dispatch(&mut self, mask: u32, cookie: u32, path: String) {
        let is_dir = mask & IN_ISDIR != 0;
        if mask & libc::IN_CREATE != 0 {
            if is_dir {
                for file in self.add_tree(&path).unwrap_or_default() {
                    self.written(file);
                }
            }
        } else if mask & libc::IN_CLOSE_WRITE != 0 {
            self.written(path);
        } else if mask & libc::IN_DELETE != 0 {
            self.queue.push_back(FsEvent {
                change: FsChange::Deleted { path },
                uid: None,
            });
        } else if mask & libc::IN_MOVED_FROM != 0 {
            self.from_cookies.insert(cookie, path);
        } else if mask & libc::IN_MOVED_TO != 0 {
            match self.from_cookies.remove(&cookie) {
                Some(from) => {
                    if is_dir {
                        self.rename_dir(&from, &path);
                    }
                    let uid = owner_of(&self.root.join(&path));
                    self.queue.push_back(FsEvent {
                        change: FsChange::Moved { from, to: path },
                        uid,
                    });
                }
                None => {
                    if is_dir {
                        let _ = self.add_tree(&path);
                    }
                    self.written(path);
                }
            }
        }
    }
}

#[async_trait]
impl EventSource for InotifySource {
    async fn next(&mut self) -> Option<FsEvent> {
        let mut buf = vec![0u8; READ_BUF];
        loop {
            if let Some(ev) = self.queue.pop_front() {
                return Some(ev);
            }
            let mut guard = match self.fd.readable().await {
                Ok(g) => g,
                Err(e) => {
                    tracing::error!(error = %e, "inotify descriptor failed");
                    return None;
                }
            };
            match guard.try_io(|fd| read_fd(fd.as_raw_fd(), &mut buf)) {
                Ok(Ok(n)) => self.translate(&buf[..n]),
                Ok(Err(e)) => {
                    tracing::error!(error = %e, "inotify read failed");
                    return None;
                }
                Err(_would_block) => {}
            }
        }
    }
}

/// Opens the best available source for `root`: fanotify, else inotify (with a warning).
pub fn open(root: &Path) -> io::Result<Box<dyn EventSource>> {
    match FanotifySource::new(root) {
        Ok(source) => Ok(Box::new(source)),
        Err(e) => {
            tracing::warn!(error = %e, "fanotify unavailable: falling back to inotify with file-owner attribution");
            Ok(Box::new(InotifySource::new(root)?))
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::assert_is_empty)]
    use super::*;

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

    fn written(p: &str) -> FsChange {
        FsChange::Written { path: p.into() }
    }

    #[test]
    fn a_from_and_to_back_to_back_is_one_move() {
        let mut p = MovePairer::default();
        assert!(p.moved_from("a.crdownload".into(), Some(7)).is_empty());
        let ev = p.moved_to("a.pdf".into(), Some(7));
        assert_eq!(
            ev[0].change,
            FsChange::Moved {
                from: "a.crdownload".into(),
                to: "a.pdf".into()
            }
        );
        assert!(p.flush().is_empty());
    }

    #[test]
    fn an_unpaired_to_is_a_write_and_an_unpaired_from_a_delete() {
        let mut p = MovePairer::default();
        assert_eq!(
            p.moved_to("in.txt".into(), None)[0].change,
            written("in.txt")
        );
        p.moved_from("out.txt".into(), None);
        assert_eq!(
            p.flush()[0].change,
            FsChange::Deleted {
                path: "out.txt".into()
            }
        );
    }

    #[test]
    fn two_froms_in_a_row_flush_the_first_as_a_delete() {
        let mut p = MovePairer::default();
        p.moved_from("one".into(), None);
        let out = p.moved_from("two".into(), None);
        assert_eq!(out[0].change, FsChange::Deleted { path: "one".into() });
    }

    #[test]
    fn paths_join_relative_to_the_root() {
        assert_eq!(join_rel("", "a"), "a");
        assert_eq!(join_rel("d/e", "a"), "d/e/a");
    }
}
