mod moves;

use std::io::ErrorKind;

use guard_proto::computer::v1::{CommitSharedFileRequest, PutSharedFileRequest};
use tonic::Code;
use unicode_normalization::{is_nfc, UnicodeNormalization};

use super::local_only::KeptLocal;
use super::state::Known;
use super::{is_ignored, safe_fs, sha_hex, SyncError, Syncer, MAX_FILE_BYTES};

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Pushed {
    Done,
    /// The server already holds exactly the local content.
    Unchanged,
    Skipped,
    Conflict,
}

fn content_type_of(path: &str) -> &'static str {
    let ext = path
        .rsplit_once('.')
        .map_or("", |(_, e)| e)
        .to_ascii_lowercase();
    match ext.as_str() {
        "txt" | "md" | "log" => "text/plain",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "json" => "application/json",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

pub(super) fn nfc(path: &str) -> String {
    path.nfc().collect()
}

/// A file with several links is never uploaded (another name could point outside the shared
/// root); the path is logged, never the content or the other names.
pub(super) fn warn_multiply_linked(rel: &str) {
    tracing::warn!(path = rel, "file has several links: not uploaded");
}

fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

impl Syncer {
    /// The NFC form of `rel`, the form the server stores. Every component that is on disk under
    /// another form is renamed to its NFC name first, never over an existing file; a taken NFC
    /// name is refused (not retried). A component that is not on disk is only normalized.
    pub(super) fn normalize_on_disk(&self, rel: &str) -> Result<String, SyncError> {
        if is_nfc(rel) {
            return Ok(rel.to_string());
        }
        let mut done = String::new();
        for comp in rel.split('/') {
            let name = nfc(comp);
            if name != comp {
                self.rename_to_nfc(&join(&done, comp), &join(&done, &name))?;
            }
            done = join(&done, &name);
        }
        Ok(done)
    }

    fn rename_to_nfc(&self, from: &str, to: &str) -> Result<(), SyncError> {
        match safe_fs::rename_noreplace(&self.cfg.root, from, to) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound || safe_fs::is_unusable_path(&e) => Ok(()),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                tracing::warn!(from, to, "NFC name is taken: not renamed and not uploaded");
                Err(SyncError::Rpc {
                    code: Code::InvalidArgument,
                    message: format!("the NFC name {to} is taken"),
                })
            }
            Err(e) => Err(e.into()),
        }
    }

    /// Lists the files under `rel` after renaming every entry that is not NFC; the list is taken
    /// again when a rename may have moved the others.
    fn list_normalized(&self, rel: &str) -> std::io::Result<Vec<safe_fs::Entry>> {
        let entries = safe_fs::list_files(&self.cfg.root, rel)?;
        let mut renamed = false;
        for entry in entries.iter().filter(|e| !is_nfc(&e.rel)) {
            renamed |= self.normalize_on_disk(&entry.rel).is_ok();
        }
        if renamed {
            return safe_fs::list_files(&self.cfg.root, rel);
        }
        Ok(entries)
    }

    pub(super) async fn upload(&mut self, rel: &str, uid: Option<u32>) -> Result<(), SyncError> {
        self.abs(rel)?;
        let rel = &self.normalize_on_disk(rel)?;
        let is_dir = match safe_fs::open_read(&self.cfg.root, rel) {
            Ok(Some(opened)) => opened.is_dir,
            Ok(None) => return Ok(()),
            Err(e) if safe_fs::is_multiply_linked_err(&e) => {
                warn_multiply_linked(rel);
                self.keep_local(rel, KeptLocal::MultiplyLinked);
                return Ok(());
            }
            Err(e) if safe_fs::is_unusable_path(&e) => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        if !is_dir {
            return self.upload_file(rel, uid).await.map(|_| ());
        }
        let entries = match self.list_normalized(rel) {
            Ok(entries) => entries,
            Err(e) if e.kind() == ErrorKind::NotFound || safe_fs::is_unusable_path(&e) => {
                return Ok(());
            }
            Err(e) => return Err(e.into()),
        };
        // A file that failed for a reason that may pass is returned in preference to a refused
        // one, so the retry that follows is not skipped.
        let mut first_error: Option<SyncError> = None;
        for entry in entries {
            if entry.is_file && !is_ignored(&entry.rel) {
                if let Err(e) = self.upload_file(&entry.rel, uid).await {
                    tracing::warn!(path = entry.rel, error = %e, "shared upload: file failed");
                    if first_error.as_ref().is_none_or(SyncError::is_refused) {
                        first_error = Some(e);
                    }
                }
            }
        }
        first_error.map_or(Ok(()), Err)
    }

    /// Uploads the local file `rel` as the agent of `uid`; returns whether the server now holds
    /// its content (`false`: no agent to attribute it to, or kept local), recording why not.
    pub(super) async fn upload_file(
        &mut self,
        rel: &str,
        uid: Option<u32>,
    ) -> Result<bool, SyncError> {
        let Some(agent) = self.attribute(uid, rel) else {
            tracing::warn!(
                path = rel,
                "no agent to attribute the write to: not uploaded"
            );
            self.keep_local(rel, KeptLocal::Unattributable);
            return Ok(false);
        };
        let rel = &self
            .normalize_on_disk(rel)
            .inspect_err(|e| self.note_upload(rel, Err(e)))?;
        let saved = self.push_guarded(rel, &agent).await;
        self.note_upload(rel, saved.as_ref().copied());
        saved
    }

    /// Uploads the local `rel` without overwriting a server version this VM has not seen.
    /// Returns whether the server now holds the local content (at `rel` or as a conflict copy);
    /// `false` when it is only on this VM's disk (unreadable, too large, or the copy refused).
    async fn push_guarded(&mut self, rel: &str, agent: &str) -> Result<bool, SyncError> {
        if self.diverged.contains_key(rel) {
            // Nothing destructive follows: unsaved content stays in the local file.
            return self.push_diverged(rel, agent).await;
        }
        let before = self.known.get(rel).map(|k| k.version);
        match self.push(rel, agent, before.unwrap_or(0)).await? {
            Pushed::Conflict => {}
            pushed => return Ok(pushed != Pushed::Skipped),
        }
        // The server holds a newer version than the one this write was based on: pull it.
        // The pull keeps this local version as a conflict copy and uploads that.
        self.pull().await?;
        if let Some(saved) = self.settled_by_pull(rel, agent, before).await? {
            return Ok(saved);
        }
        // Nothing newer after the cursor, yet the server refused: the newer version may sit
        // below the cursor. List everything again before writing.
        self.relist().await?;
        if let Some(saved) = self.settled_by_pull(rel, agent, before).await? {
            return Ok(saved);
        }
        let expected = self.known.get(rel).map_or(0, |k| k.version);
        match self.push(rel, agent, expected).await? {
            Pushed::Conflict => Err(SyncError::Protocol("version conflict persists".into())),
            pushed => Ok(pushed != Pushed::Skipped),
        }
    }

    /// After a pull that followed a refused write of `rel` (known at `before`): `Some(saved)`
    /// when the pull resolved it, `None` when it brought nothing newer for `rel`.
    async fn settled_by_pull(
        &mut self,
        rel: &str,
        agent: &str,
        before: Option<i32>,
    ) -> Result<Option<bool>, SyncError> {
        if self.diverged.contains_key(rel) {
            // The newer version could not be applied here: it must not be overwritten.
            return self.push_diverged(rel, agent).await.map(Some);
        }
        // A newer version was applied; the local one was kept as a conflict copy.
        Ok((self.known.get(rel).map(|k| k.version) != before).then_some(true))
    }

    /// Pulls from the start of the feed; a pull that fails before any page keeps the cursor.
    async fn relist(&mut self) -> Result<(), SyncError> {
        let saved = std::mem::take(&mut self.cursor);
        let pulled = self.pull().await;
        if pulled.is_err() && self.cursor.is_empty() {
            self.cursor = saved;
        }
        pulled.map(|_| ())
    }

    /// Uploads the local `rel`, whose server version this VM never applied. That version wins:
    /// the local content becomes a conflict copy on the server, unless the server version is
    /// gone (then the local file is created) or the local file already matches it.
    /// Returns whether the server now holds the local content (at `rel` or as a conflict copy);
    /// `false` when it is only on this VM's disk (unreadable, too large, or the copy refused).
    async fn push_diverged(&mut self, rel: &str, agent: &str) -> Result<bool, SyncError> {
        let Some(bytes) = self.read_local(rel)? else {
            return Ok(false);
        };
        let sha256 = sha_hex(&bytes);
        if self.diverged.get(rel).is_some_and(|d| d.sha256 == sha256) {
            if let Some(d) = self.diverged.remove(rel) {
                self.known.insert(rel.to_string(), d);
            }
            self.persist().await?;
            return Ok(true);
        }
        if self.push_bytes(rel, agent, bytes.clone(), Some(0)).await? == Pushed::Done {
            self.diverged.remove(rel);
            self.persist().await?;
            return Ok(true);
        }
        let Some(copy) = self.upload_conflict_copy(rel, agent, bytes, true).await? else {
            return Ok(false);
        };
        tracing::warn!(
            path = rel,
            copy,
            "server version was never applied here: local version uploaded as a conflict copy"
        );
        Ok(true)
    }

    /// The regular file `rel` as it is on disk, read without following symlinks; `None` when it
    /// is missing, not a regular file, in an unusable path or too large to sync.
    fn read_local(&self, rel: &str) -> Result<Option<Vec<u8>>, SyncError> {
        self.abs(rel)?;
        let opened = match safe_fs::open_read(&self.cfg.root, rel) {
            Ok(Some(o)) => o,
            Ok(None) => return Ok(None),
            // Reported here, recorded by the caller: `None` ends as `Ok(false)` in `note_upload`.
            Err(e) if safe_fs::is_multiply_linked_err(&e) => {
                warn_multiply_linked(rel);
                return Ok(None);
            }
            Err(e) if safe_fs::is_unusable_path(&e) => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if !opened.is_file {
            return Ok(None);
        }
        if opened.len > MAX_FILE_BYTES {
            tracing::warn!(path = rel, size = opened.len, "file too large to sync");
            return Ok(None);
        }
        Ok(Some(opened.read_all()?))
    }

    /// Put, upload, commit of the local `rel`. `expected` is the optimistic-concurrency version
    /// (0: the file must not exist on the server).
    async fn push(&mut self, rel: &str, agent: &str, expected: i32) -> Result<Pushed, SyncError> {
        let Some(bytes) = self.read_local(rel)? else {
            return Ok(Pushed::Skipped);
        };
        if self
            .known
            .get(rel)
            .is_some_and(|k| k.sha256 == sha_hex(&bytes))
        {
            // The server already holds exactly this content (a pull wrote it, or it was
            // rewritten unchanged): nothing to upload, and no echo of pulled changes.
            return Ok(Pushed::Unchanged);
        }
        self.push_bytes(rel, agent, bytes, Some(expected)).await
    }

    /// Put, upload, commit of `bytes` as the server file `rel`; never `Skipped`. Bytes above
    /// [`MAX_FILE_BYTES`] are refused before any rpc.
    pub(super) async fn push_bytes(
        &mut self,
        rel: &str,
        agent: &str,
        bytes: Vec<u8>,
        expected: Option<i32>,
    ) -> Result<Pushed, SyncError> {
        debug_assert!(is_nfc(rel), "{rel} reached the server un-normalized");
        let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        if size > MAX_FILE_BYTES {
            return Err(SyncError::TooLarge { size });
        }
        let sha256 = sha_hex(&bytes);
        let content_type = content_type_of(rel);
        let size_bytes = i64::try_from(bytes.len()).unwrap_or(i64::MAX);
        let put = PutSharedFileRequest {
            user_id: self.cfg.user_id.clone(),
            vm_id: self.cfg.vm_id.clone(),
            agent_id: agent.to_string(),
            path: rel.to_string(),
            sha256: sha256.clone(),
            size_bytes,
            content_type: content_type.to_string(),
            expected_version: expected,
        };
        let target = match self.api.put(put).await {
            Err(e) if e.is_version_conflict() => return Ok(Pushed::Conflict),
            other => other?,
        };
        self.store
            .upload(&target.upload_url, bytes, &sha256, content_type)
            .await?;
        let commit = CommitSharedFileRequest {
            user_id: self.cfg.user_id.clone(),
            vm_id: self.cfg.vm_id.clone(),
            agent_id: agent.to_string(),
            path: rel.to_string(),
            sha256: sha256.clone(),
            size_bytes,
            content_type: content_type.to_string(),
            expected_version: expected,
        };
        let file = match self.api.commit(commit).await {
            Err(e) if e.is_version_conflict() => return Ok(Pushed::Conflict),
            other => other?,
        };
        self.known.insert(
            rel.to_string(),
            Known {
                version: file.version,
                sha256,
            },
        );
        self.forget_kept_local(rel);
        self.persist().await?;
        Ok(Pushed::Done)
    }
}
