use std::time::Duration;

use async_trait::async_trait;
use tokio::time::Instant;

use super::{MAX_ATTEMPTS, RETRY_BASE, RETRY_CAP};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FsChange {
    Written { path: String },
    Deleted { path: String },
    Moved { from: String, to: String },
    Rescan,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FsEvent {
    pub change: FsChange,
    pub uid: Option<u32>,
}

#[async_trait]
pub trait EventSource: Send {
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

const IGNORED_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "__pycache__",
    ".venv",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".DS_Store",
    "Thumbs.db",
];

const IGNORED_EXTENSIONS: &[&str] = &[
    ".swp",
    ".swo",
    ".crdownload",
    ".pyc",
    ".pyo",
    ".tmp",
    ".part",
];

#[must_use]
pub fn is_ignored_name(name: &str) -> bool {
    name.starts_with(".~")
        || IGNORED_NAMES.contains(&name)
        || IGNORED_EXTENSIONS.iter().any(|ext| name.ends_with(ext))
}

#[must_use]
pub fn is_ignored(path: &str) -> bool {
    path.split('/').any(is_ignored_name)
}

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Due {
    pub event: FsEvent,
    pub also_write: bool,
    attempts: u8,
}

#[derive(Debug, Clone)]
struct Pending {
    due: Due,
    at: Instant,
}

pub(super) fn under(path: &str, dir: &str) -> bool {
    path == dir
        || path
            .strip_prefix(dir)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn key_of(change: &FsChange) -> Option<&str> {
    match change {
        FsChange::Written { path } | FsChange::Deleted { path } => Some(path),
        FsChange::Moved { to, .. } => Some(to),
        FsChange::Rescan => None,
    }
}

#[derive(Debug)]
pub struct Debouncer {
    delay: Duration,
    pending: Vec<Pending>,
}

impl Debouncer {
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
            FsChange::Rescan => {
                if self.find(None).is_none() {
                    let change = FsChange::Rescan;
                    self.add(FsEvent { change, uid }, false, at);
                }
            }
        }
    }

    #[cfg(test)]
    pub fn take_due(&mut self, now: Instant) -> Vec<Due> {
        let (due, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut self.pending)
            .into_iter()
            .partition(|p| p.at <= now);
        self.pending = keep;
        due.into_iter().map(|p| p.due).collect()
    }

    pub fn take_next_due(&mut self, now: Instant) -> Option<Due> {
        let i = self.pending.iter().position(|p| p.at <= now)?;
        Some(self.pending.remove(i).due)
    }

    #[must_use]
    pub fn next_due(&self) -> Option<Instant> {
        self.pending.iter().map(|p| p.at).min()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    pub fn cancel_deleted(&mut self, path: &str) {
        self.pending
            .retain(|p| !matches!(&p.due.event.change, FsChange::Deleted { path: d } if d == path));
    }

    #[must_use]
    pub fn has_write(&self, path: &str) -> bool {
        self.pending.iter().any(|p| match &p.due.event.change {
            FsChange::Written { path: at } | FsChange::Moved { to: at, .. } => under(path, at),
            FsChange::Deleted { .. } | FsChange::Rescan => false,
        })
    }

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

    #[must_use]
    pub fn rescan_pending(&self) -> bool {
        self.find(None).is_some()
    }

    fn backoff(attempts: u8) -> Duration {
        let doublings = u32::from(attempts.saturating_sub(1)).min(16);
        RETRY_BASE.saturating_mul(1 << doublings).min(RETRY_CAP)
    }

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
