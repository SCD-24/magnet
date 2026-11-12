use std::time::Duration;

use async_trait::async_trait;
use tokio::time::Instant;

use super::{MAX_ATTEMPTS, RETRY_BASE, RETRY_CAP};

/// What happened to a path inside `/shared` (paths are relative and `/`-separated).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FsChange {
    /// A file was written and closed (or a tree was moved in).
    Written {
        /// The file.
        path: String,
    },
    /// A file or directory was removed.
    Deleted {
        /// The removed path.
        path: String,
    },
    /// A file or directory was renamed.
    Moved {
        /// Old path.
        from: String,
        /// New path.
        to: String,
    },
    /// Something may have been missed: compare the whole tree with what the server holds.
    Rescan,
}

/// A change with the uid of whoever caused it, when known.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FsEvent {
    /// What happened.
    pub change: FsChange,
    /// The writer's uid.
    pub uid: Option<u32>,
}

/// A stream of filesystem events.
#[async_trait]
pub trait EventSource: Send {
    /// The next event; `None` when the source is closed.
    async fn next(&mut self) -> Option<FsEvent>;
}

#[async_trait]
impl EventSource for Box<dyn EventSource> {
    async fn next(&mut self) -> Option<FsEvent> {
        (**self).next().await
    }
}

#[async_trait]
impl EventSource for tokio::sync::mpsc::Receiver<FsEvent> {
    async fn next(&mut self) -> Option<FsEvent> {
        self.recv().await
    }
}

/// Whether a file name is an editor or browser scratch file that must not be synced.
#[must_use]
#[allow(clippy::case_sensitive_file_extension_comparisons)]
pub fn is_ignored_name(name: &str) -> bool {
    name.starts_with(".~") || name.ends_with(".swp") || name.ends_with(".crdownload")
}

/// Whether any component of a relative path is a scratch name.
#[must_use]
pub fn is_ignored(path: &str) -> bool {
    path.split('/').any(is_ignored_name)
}

/// Drops scratch files from a change: a scratch file renamed to a real name is a plain write of
/// the real name, and a real file renamed to a scratch name is gone.
#[must_use]
pub fn normalize(change: FsChange) -> Option<FsChange> {
    match change {
        FsChange::Written { path } | FsChange::Deleted { path } if is_ignored(&path) => None,
        FsChange::Moved { from, to } => match (is_ignored(&from), is_ignored(&to)) {
            (true, true) => None,
            (true, false) => Some(FsChange::Written { path: to }),
            (false, true) => Some(FsChange::Deleted { path: from }),
            (false, false) => Some(FsChange::Moved { from, to }),
        },
        other => Some(other),
    }
}

/// A change whose debounce window closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Due {
    /// The change.
    pub event: FsEvent,
    /// For a move: the content was also written after the rename, so upload `to` as well.
    pub also_write: bool,
    attempts: u8,
}

#[derive(Debug, Clone)]
struct Pending {
    due: Due,
    at: Instant,
}

/// Whether `path` is `dir` or lies inside it.
pub(super) fn under(path: &str, dir: &str) -> bool {
    path == dir
        || path
            .strip_prefix(dir)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// The path an event is coalesced by; `None` for a rescan, which is kept apart from every path.
fn key_of(change: &FsChange) -> Option<&str> {
    match change {
        FsChange::Written { path } | FsChange::Deleted { path } => Some(path),
        FsChange::Moved { to, .. } => Some(to),
        FsChange::Rescan => None,
    }
}

/// Coalesces events per path and releases them once the path was quiet for the delay.
#[derive(Debug)]
pub struct Debouncer {
    delay: Duration,
    pending: Vec<Pending>,
}

impl Debouncer {
    /// A debouncer holding events back for `delay`.
    #[must_use]
    pub fn new(delay: Duration) -> Self {
        Self {
            delay,
            pending: Vec::new(),
        }
    }

    fn position(&self, key: &str) -> Option<usize> {
        self.find(Some(key))
    }

    fn find(&self, key: Option<&str>) -> Option<usize> {
        self.pending
            .iter()
            .position(|p| key_of(&p.due.event.change) == key)
    }

    fn add(&mut self, event: FsEvent, also_write: bool, at: Instant) {
        self.pending.push(Pending {
            due: Due {
                event,
                also_write,
                attempts: 0,
            },
            at,
        });
    }

    /// Takes in an event seen at `now`.
    pub fn push(&mut self, event: FsEvent, now: Instant) {
        let Some(change) = normalize(event.change) else {
            return;
        };
        let at = now + self.delay;
        let uid = event.uid;
        match change {
            FsChange::Written { path } => match self.position(&path) {
                Some(i) if matches!(self.pending[i].due.event.change, FsChange::Moved { .. }) => {
                    self.pending[i].due.also_write = true;
                }
                found => {
                    if let Some(i) = found {
                        self.pending.remove(i);
                    }
                    let change = FsChange::Written { path };
                    self.add(FsEvent { change, uid }, false, at);
                }
            },
            FsChange::Deleted { path } => {
                if let Some(i) = self.position(&path) {
                    self.pending.remove(i);
                }
                self.add(
                    FsEvent {
                        change: FsChange::Deleted { path },
                        uid,
                    },
                    false,
                    at,
                );
            }
            FsChange::Moved { from, to } => {
                // Content still waiting to be uploaded under the old name now lives under the
                // new one, and the server never saw the old name.
                if let Some(i) = self.position(&from) {
                    if matches!(self.pending[i].due.event.change, FsChange::Written { .. }) {
                        let old = self.pending.remove(i);
                        let change = FsChange::Written { path: to };
                        self.add(
                            FsEvent {
                                change,
                                uid: old.due.event.uid,
                            },
                            false,
                            at,
                        );
                        return;
                    }
                }
                let mut also_write = false;
                if let Some(i) = self.position(&to) {
                    also_write =
                        matches!(self.pending[i].due.event.change, FsChange::Written { .. });
                    self.pending.remove(i);
                }
                let change = FsChange::Moved { from, to };
                self.add(FsEvent { change, uid }, also_write, at);
            }
            // One waiting rescan covers every later request: it runs after them.
            FsChange::Rescan => {
                if self.find(None).is_none() {
                    let change = FsChange::Rescan;
                    self.add(FsEvent { change, uid }, false, at);
                }
            }
        }
    }

    /// Removes and returns, in arrival order, the events whose window closed by `now`.
    #[cfg(test)]
    pub fn take_due(&mut self, now: Instant) -> Vec<Due> {
        let (due, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut self.pending)
            .into_iter()
            .partition(|p| p.at <= now);
        self.pending = keep;
        due.into_iter().map(|p| p.due).collect()
    }

    /// Removes and returns the first-arrived event whose window closed by `now`. The others stay
    /// waiting, so they are seen by [`Self::has_write`] while this one is handled.
    pub fn take_next_due(&mut self, now: Instant) -> Option<Due> {
        let i = self.pending.iter().position(|p| p.at <= now)?;
        Some(self.pending.remove(i).due)
    }

    /// When the next event falls due.
    #[must_use]
    pub fn next_due(&self) -> Option<Instant> {
        self.pending.iter().map(|p| p.at).min()
    }

    /// Whether nothing is waiting.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    /// Forgets a waiting deletion of `path` (the server's newer version came back).
    pub fn cancel_deleted(&mut self, path: &str) {
        self.pending
            .retain(|p| !matches!(&p.due.event.change, FsChange::Deleted { path: d } if d == path));
    }

    /// Whether a change other than a deletion is waiting for `path` or a directory holding it:
    /// local content there that is not handled yet.
    #[must_use]
    pub fn has_write(&self, path: &str) -> bool {
        self.pending.iter().any(|p| match &p.due.event.change {
            FsChange::Written { path: at } | FsChange::Moved { to: at, .. } => under(path, at),
            FsChange::Deleted { .. } | FsChange::Rescan => false,
        })
    }

    /// The paths whose local content is waiting to be handled (written files or directories and
    /// move targets), in arrival order, retries included.
    pub fn pending_paths(&self) -> impl Iterator<Item = &str> {
        self.pending
            .iter()
            .filter_map(|p| match &p.due.event.change {
                FsChange::Written { path } | FsChange::Moved { to: path, .. } => {
                    Some(path.as_str())
                }
                FsChange::Deleted { .. } | FsChange::Rescan => None,
            })
    }

    /// Makes every waiting event due by `now`, ignoring debounce windows and retry backoff. Tries
    /// are untouched: each failure still counts once toward the event's drop.
    pub fn expedite(&mut self, now: Instant) {
        for p in &mut self.pending {
            p.at = p.at.min(now);
        }
    }

    /// Whether a rescan is waiting.
    #[must_use]
    pub fn rescan_pending(&self) -> bool {
        self.find(None).is_some()
    }

    /// The wait before try number `attempts + 1`: `RETRY_BASE` doubled per failure, capped.
    fn backoff(attempts: u8) -> Duration {
        let doublings = u32::from(attempts.saturating_sub(1)).min(16);
        RETRY_BASE.saturating_mul(1 << doublings).min(RETRY_CAP)
    }

    /// Schedules a failed event again after its backoff, counted from `now`. Returns whether the
    /// event was dropped: its attempts are used up. An event that a newer one for the same path
    /// replaced is not a drop, the newer one carries the change.
    pub(super) fn requeue(&mut self, mut due: Due, now: Instant) -> bool {
        due.attempts = due.attempts.saturating_add(1);
        if due.attempts >= MAX_ATTEMPTS {
            return true;
        }
        if self.find(key_of(&due.event.change)).is_none() {
            let at = now + Self::backoff(due.attempts);
            self.pending.push(Pending { due, at });
        }
        false
    }
}
