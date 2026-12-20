use std::collections::BTreeMap;
use std::io;
use std::path::Path;

use tonic::Code;

use super::events::under;
use super::state::Known;
use super::{
    is_ignored, safe_fs, sha_hex, Debouncer, Due, FsChange, SyncError, Syncer, MAX_FILE_BYTES,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeptLocal {
    Refused { code: Option<Code> },
    MultiplyLinked,
    Unattributable,
    Dropped,
}

impl KeptLocal {
    pub(super) fn refused(e: &SyncError) -> Self {
        let code = match e {
            SyncError::Rpc { code, .. } => Some(*code),
            _ => None,
        };
        Self::Refused { code }
    }

    #[must_use]
    pub fn reason(self) -> LocalOnlyReason {
        match self {
            Self::Refused { .. } => LocalOnlyReason::Refused,
            Self::MultiplyLinked => LocalOnlyReason::MultiplyLinked,
            Self::Unattributable => LocalOnlyReason::Unattributable,
            Self::Dropped => LocalOnlyReason::Dropped,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum LocalOnlyReason {
    Pending,
    Refused,
    MultiplyLinked,
    Unattributable,
    Dropped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalOnlyFile {
    pub path: String,
    pub reason: LocalOnlyReason,
}

pub fn list_local_only(
    root: &Path,
    known: &BTreeMap<String, Known>,
    kept: &BTreeMap<String, KeptLocal>,
    debouncer: &Debouncer,
) -> io::Result<Vec<LocalOnlyFile>> {
    let mut out = Vec::new();
    for entry in safe_fs::list_files(root, "")? {
        if !entry.is_file || is_ignored(&entry.rel) {
            continue;
        }
        let state = local_state(root, &entry.rel, known)?;
        if state == LocalState::Synced {
            continue;
        }
        let mut reason = reason_of(&entry.rel, kept, debouncer);
        if state == LocalState::MultiplyLinked && reason != LocalOnlyReason::Pending {
            reason = LocalOnlyReason::MultiplyLinked;
        }
        out.push(LocalOnlyFile {
            path: entry.rel,
            reason,
        });
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LocalState {
    Synced,
    LocalOnly,
    MultiplyLinked,
}

fn local_state(root: &Path, rel: &str, known: &BTreeMap<String, Known>) -> io::Result<LocalState> {
    match safe_fs::read_file(root, rel, MAX_FILE_BYTES) {
        Ok(Some(read)) => Ok(
            if known
                .get(rel)
                .is_none_or(|k| k.sha256 != sha_hex(&read.bytes))
            {
                LocalState::LocalOnly
            } else {
                LocalState::Synced
            },
        ),
        Ok(None) => Ok(LocalState::Synced),
        Err(e) if e.kind() == io::ErrorKind::FileTooLarge => Ok(LocalState::LocalOnly),
        Err(e) if safe_fs::is_multiply_linked_err(&e) => Ok(LocalState::MultiplyLinked),
        Err(e) if safe_fs::is_unusable_path(&e) => Ok(LocalState::Synced),
        Err(e) => Err(e),
    }
}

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
    pub fn local_only(&self) -> io::Result<Vec<LocalOnlyFile>> {
        list_local_only(
            &self.cfg.root,
            &self.known,
            &self.kept_local,
            &self.debouncer,
        )
    }

    pub(super) fn keep_local(&mut self, rel: &str, why: KeptLocal) {
        self.kept_local.insert(rel.to_string(), why);
    }

    pub(super) fn forget_kept_local(&mut self, rel: &str) {
        self.kept_local.remove(rel);
    }

    pub(super) async fn release_unlinked(&mut self) -> Result<(), SyncError> {
        let linked: Vec<String> = self
            .kept_local
            .iter()
            .filter(|(_, why)| **why == KeptLocal::MultiplyLinked)
            .map(|(rel, _)| rel.clone())
            .collect();
        let mut first_error = None;
        for rel in linked {
            let uid = match safe_fs::open_read(&self.cfg.root, &rel) {
                Ok(Some(opened)) => opened.uid,
                Ok(None) => {
                    self.forget_kept_local(&rel);
                    continue;
                }
                Err(_) => continue,
            };
            if let Err(e) = self.upload_file(&rel, Some(uid)).await {
                first_error.get_or_insert(e);
            }
        }
        first_error.map_or(Ok(()), Err)
    }

    pub(super) fn note_upload(&mut self, rel: &str, result: Result<bool, &SyncError>) {
        match result {
            Ok(true) => self.forget_kept_local(rel),
            Ok(false) => {
                let linked = matches!(
                    safe_fs::open_read(&self.cfg.root, rel),
                    Err(ref e) if safe_fs::is_multiply_linked_err(e)
                );
                let why = if linked {
                    KeptLocal::MultiplyLinked
                } else {
                    KeptLocal::Refused { code: None }
                };
                self.keep_local(rel, why);
            }
            Err(e) if e.is_refused() => self.keep_local(rel, KeptLocal::refused(e)),
            Err(_) => {}
        }
    }

    pub(super) fn keep_local_after(&mut self, due: &Due, why: KeptLocal) {
        if let FsChange::Written { path } | FsChange::Moved { to: path, .. } = &due.event.change {
            self.keep_local(path, why);
        }
    }
}
