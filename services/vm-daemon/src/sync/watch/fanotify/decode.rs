//! Turning decoded fanotify records into [`FsEvent`]s, kept apart from the descriptor so it can
//! be tested without one.

use std::collections::VecDeque;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use super::{
    RawFanEvent, FAN_CLOSE_WRITE, FAN_DELETE, FAN_MOVED_FROM, FAN_MOVED_TO, FAN_ONDIR,
    FAN_Q_OVERFLOW,
};
use crate::sync::watch::{join_rel, owner_of, uid_of_pid};
use crate::sync::{FsChange, FsEvent};

/// Joins a `rename(2)` seen as separate "from" and "to" events (fanotify carries no cookie) by
/// adjacency: the kernel queues both back to back. A "from" followed by anything else is a move
/// out of `/shared`, that is, a deletion; so is one whose "to" never comes (see the source's
/// pair wait).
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

    /// Whether a "from" is waiting for its "to".
    #[must_use]
    pub fn is_pending(&self) -> bool {
        self.from.is_some()
    }
}

/// Whether the kernel marked a resolved directory path as removed. `resolve_dir`'s
/// `st_nlink == 0` check runs before its `readlink`, so a directory removed between the two
/// still resolves, to `<path> (deleted)` (the kernel's `d_path` suffix for an unlinked dentry);
/// without this check its events would name a path that does not exist.
fn is_deleted(dir: &Path) -> bool {
    dir.as_os_str().as_bytes().ends_with(b" (deleted)")
}

/// Turns records into events, pairing moves across reads.
pub(super) struct Decoder {
    root: PathBuf,
    own_pid: i32,
    pairer: MovePairer,
    queue: VecDeque<FsEvent>,
}

impl Decoder {
    pub(super) fn new(root: &Path, own_pid: i32) -> Self {
        Self {
            root: root.to_path_buf(),
            own_pid,
            pairer: MovePairer::default(),
            queue: VecDeque::new(),
        }
    }

    pub(super) fn pop(&mut self) -> Option<FsEvent> {
        self.queue.pop_front()
    }

    pub(super) fn has_pending_move(&self) -> bool {
        self.pairer.is_pending()
    }

    /// Gives up waiting for the pending "from"'s "to": it becomes a deletion.
    pub(super) fn flush_move(&mut self) {
        let out = self.pairer.flush();
        self.queue.extend(out);
    }

    fn rescan(&mut self) {
        self.flush_move();
        let change = FsChange::Rescan;
        self.queue.push_back(FsEvent { change, uid: None });
    }

    /// Queues the events for `raw`, whose directory is now at `dir` (`None` when it could not be
    /// resolved).
    pub(super) fn translate(&mut self, raw: &RawFanEvent, dir: Option<&Path>) {
        if raw.mask & FAN_Q_OVERFLOW != 0 {
            tracing::warn!("fanotify queue overflowed: rescanning /shared");
            self.rescan();
            return;
        }
        if raw.pid == self.own_pid {
            return;
        }
        let is_dir = raw.mask & FAN_ONDIR != 0;
        let relevant = raw.mask & (FAN_MOVED_FROM | FAN_MOVED_TO | FAN_DELETE) != 0
            || (raw.mask & FAN_CLOSE_WRITE != 0 && !is_dir);
        if !relevant {
            return;
        }
        let Some(dir) = dir.filter(|d| !is_deleted(d)) else {
            // The directory is gone: a removal inside it is covered by the directory's own
            // removal, anything else can no longer be placed.
            if raw.mask & FAN_DELETE != 0 {
                self.flush_move();
            } else {
                self.rescan();
            }
            return;
        };
        let Ok(rel_dir) = dir.strip_prefix(&self.root) else {
            return;
        };
        let path = join_rel(&rel_dir.to_string_lossy(), &raw.name);
        let writer = uid_of_pid(raw.pid);
        let events = if raw.mask & FAN_MOVED_FROM != 0 {
            self.pairer.moved_from(path, writer)
        } else if raw.mask & FAN_MOVED_TO != 0 {
            let uid = writer.or_else(|| owner_of(&self.root, &path));
            self.pairer.moved_to(path, uid)
        } else if raw.mask & FAN_DELETE != 0 {
            let mut out = self.pairer.flush();
            out.push(FsEvent {
                change: FsChange::Deleted { path },
                uid: writer,
            });
            out
        } else {
            let uid = writer.or_else(|| owner_of(&self.root, &path));
            let mut out = self.pairer.flush();
            out.push(FsEvent {
                change: FsChange::Written { path },
                uid,
            });
            out
        };
        self.queue.extend(events);
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::assert_is_empty)]
    use super::*;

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

    const PID: i32 = i32::MAX;

    fn raw(mask: u64, name: &str) -> RawFanEvent {
        let (handle, name) = (vec![0; 8], name.to_string());
        RawFanEvent {
            mask,
            pid: PID,
            handle,
            name,
        }
    }

    fn drain(d: &mut Decoder) -> Vec<FsChange> {
        std::iter::from_fn(|| d.pop()).map(|e| e.change).collect()
    }

    fn decoder() -> Decoder {
        Decoder::new(Path::new("/shared"), 1)
    }

    #[test]
    fn an_overflow_is_a_rescan() {
        let mut d = decoder();
        let overflow = RawFanEvent {
            mask: FAN_Q_OVERFLOW,
            pid: 0,
            handle: Vec::new(),
            name: String::new(),
        };
        d.translate(&overflow, None);
        assert_eq!(drain(&mut d), vec![FsChange::Rescan]);
    }

    #[test]
    fn events_in_a_removed_directory_are_never_paths() {
        let mut d = decoder();
        let gone = Path::new("/shared/d (deleted)");
        d.translate(&raw(FAN_DELETE, "f"), Some(gone));
        d.translate(&raw(FAN_DELETE, "g"), None);
        assert!(drain(&mut d).is_empty());
        d.translate(&raw(FAN_CLOSE_WRITE, "f"), Some(gone));
        d.translate(&raw(FAN_MOVED_TO, "h"), None);
        assert_eq!(drain(&mut d), vec![FsChange::Rescan, FsChange::Rescan]);
    }

    #[test]
    fn a_from_waits_for_its_to_and_any_other_event_flushes_it() {
        let mut d = decoder();
        let docs = Some(Path::new("/shared/docs"));
        d.translate(&raw(FAN_MOVED_FROM, "a"), docs);
        assert!(drain(&mut d).is_empty());
        assert!(d.has_pending_move());
        d.translate(&raw(FAN_CLOSE_WRITE, "b"), docs);
        let deleted = FsChange::Deleted {
            path: "docs/a".into(),
        };
        assert_eq!(drain(&mut d), vec![deleted, written("docs/b")]);
    }
}
