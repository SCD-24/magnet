//! Files only on this VM: the last outcome of each path that did not reach the server, and the
//! listing of every local file the server does not hold, each with why.

use std::collections::BTreeMap;
use std::io;
use std::path::Path;

use tonic::Code;

use super::events::under;
use super::state::Known;
use super::{
    is_ignored, safe_fs, sha_hex, Debouncer, Due, FsChange, SyncError, Syncer, MAX_FILE_BYTES,
};

/// The last outcome of a path whose local content did not reach the server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeptLocal {
    /// The write is refused for good. `code` is the server's status; `None` when it never
    /// reached the server (too large to sync, or the upload kept it local).
    Refused {
        /// The server's status code, when the server answered.
        code: Option<Code>,
    },
    /// No agent to attribute the write to.
    Unattributable,
    /// The event used up its tries.
    Dropped,
}

impl KeptLocal {
    /// The record of the refusal `e`.
    pub(super) fn refused(e: &SyncError) -> Self {
        let code = match e {
            SyncError::Rpc { code, .. } => Some(*code),
            _ => None,
        };
        Self::Refused { code }
    }

    /// The reason a file with this record is listed under.
    #[must_use]
    pub fn reason(self) -> LocalOnlyReason {
        match self {
            Self::Refused { .. } => LocalOnlyReason::Refused,
            Self::Unattributable => LocalOnlyReason::Unattributable,
            Self::Dropped => LocalOnlyReason::Dropped,
        }
    }
}

/// Why a file is only on this VM.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum LocalOnlyReason {
    /// A write of it (or of a directory holding it), or a rescan, is waiting and will be tried.
    Pending,
    /// The server refused it for good, or it is too large to sync.
    Refused,
    /// No agent to attribute it to.
    Unattributable,
    /// Nothing will try it again: its event used up its tries, or nothing recorded an outcome.
    Dropped,
}

/// A local file the server does not hold.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalOnlyFile {
    /// The path relative to the shared root, as on disk.
    pub path: String,
    /// Why it is only here.
    pub reason: LocalOnlyReason,
}

/// Every regular file under `root` that is not ignored and whose content is not the one `known`
/// holds, in path order, each with its reason: pending when a write of it or a rescan is
/// waiting in `debouncer` (also when an outcome is recorded), else the record in `kept` of it or
/// of the nearest directory holding it, else dropped. Reads only; symlinks are never followed.
///
/// # Errors
/// When `root` cannot be listed or a file in it cannot be read.
pub fn list_local_only(
    root: &Path,
    known: &BTreeMap<String, Known>,
    kept: &BTreeMap<String, KeptLocal>,
    debouncer: &Debouncer,
) -> io::Result<Vec<LocalOnlyFile>> {
    let mut out = Vec::new();
    for entry in safe_fs::list_files(root, "")? {
        if !entry.is_file || is_ignored(&entry.rel) || !is_local_only(root, &entry.rel, known)? {
            continue;
        }
        let reason = reason_of(&entry.rel, kept, debouncer);
        out.push(LocalOnlyFile {
            path: entry.rel,
            reason,
        });
    }
    Ok(out)
}

/// Whether the file `rel` holds content the server does not: not the known version, or too
/// large to sync. A file that is gone or in an unusable path has nothing left to lose.
fn is_local_only(root: &Path, rel: &str, known: &BTreeMap<String, Known>) -> io::Result<bool> {
    match safe_fs::read_file(root, rel, MAX_FILE_BYTES) {
        Ok(Some(read)) => Ok(known
            .get(rel)
            .is_none_or(|k| k.sha256 != sha_hex(&read.bytes))),
        Ok(None) => Ok(false),
        Err(e) if e.kind() == io::ErrorKind::FileTooLarge => Ok(true),
        Err(e) if safe_fs::is_unusable_path(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

/// Why the local-only file `rel` is not on the server; a waiting write wins over a record.
fn reason_of(
    rel: &str,
    kept: &BTreeMap<String, KeptLocal>,
    debouncer: &Debouncer,
) -> LocalOnlyReason {
    if debouncer.rescan_pending() || debouncer.pending_paths().any(|p| under(rel, p)) {
        return LocalOnlyReason::Pending;
    }
    record_of(rel, kept).map_or(LocalOnlyReason::Dropped, KeptLocal::reason)
}

/// The record of `rel`, or of the nearest directory holding it.
fn record_of(rel: &str, kept: &BTreeMap<String, KeptLocal>) -> Option<KeptLocal> {
    let mut at = rel;
    loop {
        if let Some(record) = kept.get(at) {
            return Some(*record);
        }
        at = at.rsplit_once('/')?.0;
    }
}

impl Syncer {
    /// Every local file the server does not hold, with why; see [`list_local_only`].
    ///
    /// # Errors
    /// When the shared root cannot be listed or a file in it cannot be read.
    pub fn local_only(&self) -> io::Result<Vec<LocalOnlyFile>> {
        list_local_only(
            &self.cfg.root,
            &self.known,
            &self.kept_local,
            &self.debouncer,
        )
    }

    /// Records `why` the local content of `rel` did not reach the server.
    pub(super) fn keep_local(&mut self, rel: &str, why: KeptLocal) {
        self.kept_local.insert(rel.to_string(), why);
    }

    /// Forgets the record of `rel`: the server holds its local content.
    pub(super) fn forget_kept_local(&mut self, rel: &str) {
        self.kept_local.remove(rel);
    }

    /// Records the outcome of an upload of `rel` (`Ok(saved)`: whether the server now holds the
    /// local content). A failure that may pass on a later try leaves the record as it is.
    pub(super) fn note_upload(&mut self, rel: &str, result: Result<bool, &SyncError>) {
        match result {
            Ok(true) => self.forget_kept_local(rel),
            Ok(false) => self.keep_local(rel, KeptLocal::Refused { code: None }),
            Err(e) if e.is_refused() => self.keep_local(rel, KeptLocal::refused(e)),
            Err(_) => {}
        }
    }

    /// Records `why` the event `due` left the local content it carries on this VM only; a
    /// deletion or a rescan carries none.
    pub(super) fn keep_local_after(&mut self, due: &Due, why: KeptLocal) {
        if let FsChange::Written { path } | FsChange::Moved { to: path, .. } = &due.event.change {
            self.keep_local(path, why);
        }
    }
}
