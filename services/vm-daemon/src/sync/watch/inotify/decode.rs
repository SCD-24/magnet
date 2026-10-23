//! Turning inotify records into [`FsEvent`]s, kept apart from the descriptor so it can be tested
//! without one (adding a watch takes the descriptor as an argument).

use std::collections::{HashMap, VecDeque};
use std::io;
use std::os::fd::RawFd;
use std::path::{Path, PathBuf};

use super::add_watch;
use crate::sync::watch::{join_rel, owner_of, rd_u32, rd_usize};
use crate::sync::{safe_fs, FsChange, FsEvent};

const IN_ISDIR: u32 = 0x4000_0000;
const IN_Q_OVERFLOW: u32 = 0x4000;
const IN_HEADER: usize = 16;

/// The watched directories and the pending half of a rename.
pub(super) struct Decoder {
    root: PathBuf,
    /// Watch descriptor to the watched directory, relative to `root` ("" is the root).
    dirs: HashMap<i32, String>,
    /// The cookie and path of a "from" waiting for its "to". The kernel queues both halves back
    /// to back, so any other event (or the source's pair wait) turns it into a deletion.
    from_cookie: Option<(u32, String)>,
    queue: VecDeque<FsEvent>,
}

impl Decoder {
    pub(super) fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            dirs: HashMap::new(),
            from_cookie: None,
            queue: VecDeque::new(),
        }
    }

    pub(super) fn pop(&mut self) -> Option<FsEvent> {
        self.queue.pop_front()
    }

    pub(super) fn has_pending_move(&self) -> bool {
        self.from_cookie.is_some()
    }

    /// Gives up waiting for the pending "from"'s "to": it becomes a deletion.
    pub(super) fn flush_move(&mut self) {
        if let Some((_, path)) = self.from_cookie.take() {
            self.push(FsChange::Deleted { path }, None);
        }
    }

    fn push(&mut self, change: FsChange, uid: Option<u32>) {
        self.queue.push_back(FsEvent { change, uid });
    }

    fn rescan(&mut self) {
        self.flush_move();
        self.push(FsChange::Rescan, None);
    }

    fn watch_failed(&mut self, rel: &str, e: &io::Error) {
        tracing::error!(path = rel, error = %e, "cannot watch a /shared directory: rescanning");
        self.rescan();
    }

    /// Watches `rel_dir` and the directories below it; returns the files already inside. A
    /// subdirectory that cannot be watched is logged and queues a rescan; a listed entry that is
    /// not a directory (`ENOTDIR`, symlinks included) is skipped.
    ///
    /// # Errors
    /// When `rel_dir` itself cannot be watched or listed.
    pub(super) fn add_tree(&mut self, fd: RawFd, rel_dir: &str) -> io::Result<Vec<String>> {
        let wd = add_watch(fd, &self.root, rel_dir)?;
        self.dirs.insert(wd, rel_dir.to_string());
        let mut files = Vec::new();
        for entry in safe_fs::list_files(&self.root, rel_dir)? {
            if entry.is_file {
                files.push(entry.rel);
                continue;
            }
            match add_watch(fd, &self.root, &entry.rel) {
                Ok(wd) => {
                    self.dirs.insert(wd, entry.rel);
                }
                Err(e) if e.raw_os_error() == Some(libc::ENOTDIR) => {}
                Err(e) => self.watch_failed(&entry.rel, &e),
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
        let uid = owner_of(&self.root, &path);
        self.push(FsChange::Written { path }, uid);
    }

    /// Queues the events of one `read(2)`; `fd` is the inotify instance new directories are
    /// watched on.
    pub(super) fn feed(&mut self, fd: RawFd, buf: &[u8]) {
        let mut off = 0;
        while off + IN_HEADER <= buf.len() {
            let wd = i32::from_ne_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]);
            let mask = rd_u32(buf, off + 4);
            let cookie = rd_u32(buf, off + 8);
            let len = rd_usize(buf, off + 12);
            let end = (off + IN_HEADER).saturating_add(len).min(buf.len());
            let raw = &buf[off + IN_HEADER..end];
            let name = String::from_utf8_lossy(
                &raw[..raw.iter().position(|b| *b == 0).unwrap_or(raw.len())],
            )
            .into_owned();
            off = end;
            if mask & IN_Q_OVERFLOW != 0 {
                tracing::warn!("inotify queue overflowed: rescanning /shared");
                self.rescan();
                continue;
            }
            let Some(dir) = self.dirs.get(&wd).cloned() else {
                continue;
            };
            self.dispatch(fd, mask, cookie, join_rel(&dir, &name));
        }
    }

    fn dispatch(&mut self, fd: RawFd, mask: u32, cookie: u32, path: String) {
        let is_dir = mask & IN_ISDIR != 0;
        if mask & libc::IN_MOVED_TO != 0 {
            self.moved_to(fd, cookie, is_dir, path);
            return;
        }
        let acted = libc::IN_CLOSE_WRITE | libc::IN_DELETE | libc::IN_MOVED_FROM;
        if mask & acted == 0 && !(mask & libc::IN_CREATE != 0 && is_dir) {
            return;
        }
        self.flush_move();
        if mask & libc::IN_CREATE != 0 {
            match self.add_tree(fd, &path) {
                Ok(files) => files.into_iter().for_each(|f| self.written(f)),
                Err(e) => self.watch_failed(&path, &e),
            }
        } else if mask & libc::IN_CLOSE_WRITE != 0 {
            self.written(path);
        } else if mask & libc::IN_DELETE != 0 {
            self.push(FsChange::Deleted { path }, None);
        } else {
            self.from_cookie = Some((cookie, path));
        }
    }

    fn moved_to(&mut self, fd: RawFd, cookie: u32, is_dir: bool, path: String) {
        match self.from_cookie.take() {
            Some((c, from)) if c == cookie => {
                if is_dir {
                    self.rename_dir(&from, &path);
                }
                let uid = owner_of(&self.root, &path);
                self.push(FsChange::Moved { from, to: path }, uid);
            }
            other => {
                self.from_cookie = other;
                self.flush_move();
                if is_dir {
                    if let Err(e) = self.add_tree(fd, &path) {
                        self.watch_failed(&path, &e);
                    }
                }
                self.written(path);
            }
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    #![allow(clippy::assert_is_empty)]
    use super::*;

    /// One inotify record.
    pub(in crate::sync::watch::inotify) fn event(
        wd: i32,
        mask: u32,
        cookie: u32,
        name: &str,
    ) -> Vec<u8> {
        let mut padded = name.as_bytes().to_vec();
        padded.push(0);
        while !padded.len().is_multiple_of(16) {
            padded.push(0);
        }
        let mut ev = Vec::new();
        ev.extend_from_slice(&wd.to_ne_bytes());
        ev.extend_from_slice(&mask.to_ne_bytes());
        ev.extend_from_slice(&cookie.to_ne_bytes());
        ev.extend_from_slice(&u32::try_from(padded.len()).unwrap().to_ne_bytes());
        ev.extend(padded);
        ev
    }

    /// A decoder rooted at `/shared` whose watch 1 is `docs`.
    pub(in crate::sync::watch::inotify) fn decoder_with_docs() -> Decoder {
        let mut d = Decoder::new(Path::new("/shared"));
        d.dirs.insert(1, "docs".into());
        d
    }

    fn drain(d: &mut Decoder) -> Vec<FsChange> {
        std::iter::from_fn(|| d.pop()).map(|e| e.change).collect()
    }

    const NO_FD: RawFd = -1;

    #[test]
    fn an_overflow_is_a_rescan() {
        let mut d = decoder_with_docs();
        d.feed(NO_FD, &event(-1, IN_Q_OVERFLOW, 0, ""));
        assert_eq!(drain(&mut d), vec![FsChange::Rescan]);
    }

    #[test]
    fn a_move_split_across_two_reads_is_one_move() {
        let mut d = decoder_with_docs();
        d.feed(NO_FD, &event(1, libc::IN_MOVED_FROM, 9, "a"));
        assert!(drain(&mut d).is_empty());
        d.feed(NO_FD, &event(1, libc::IN_MOVED_TO, 9, "b"));
        let (from, to) = ("docs/a".into(), "docs/b".into());
        assert_eq!(drain(&mut d), vec![FsChange::Moved { from, to }]);
    }

    #[test]
    fn a_from_followed_by_another_event_is_a_delete_first() {
        let mut d = decoder_with_docs();
        let mut buf = event(1, libc::IN_MOVED_FROM, 9, "a");
        buf.extend(event(1, libc::IN_DELETE, 0, "b"));
        buf.extend(event(1, libc::IN_MOVED_TO, 4, "c"));
        d.feed(NO_FD, &buf);
        let deleted = |p: &str| FsChange::Deleted { path: p.into() };
        let written = FsChange::Written {
            path: "docs/c".into(),
        };
        assert_eq!(
            drain(&mut d),
            vec![deleted("docs/a"), deleted("docs/b"), written]
        );
    }

    #[test]
    fn a_directory_that_cannot_be_watched_is_a_rescan() {
        let mut d = decoder_with_docs();
        d.feed(NO_FD, &event(1, libc::IN_CREATE | IN_ISDIR, 0, "sub"));
        assert_eq!(drain(&mut d), vec![FsChange::Rescan]);
    }
}
