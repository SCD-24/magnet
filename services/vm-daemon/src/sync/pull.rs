mod budget;
mod tombstone;

use std::io::ErrorKind;

use guard_proto::computer::v1::{ListSharedChangesRequest, SharedFileChange};
use tokio::time::Instant;

use super::push::Pushed;
use super::safe_fs::{Expect, FileRead};
use super::state::Known;
use super::{
    safe_fs, sha_hex, SyncError, Syncer, COPY_NAMES, DIR_MODE, FILE_MODE, MAX_FILE_BYTES,
    PAGE_LIMIT,
};
pub(super) use budget::Failing;

/// A short, stable label of an agent for conflict copy names.
#[must_use]
pub fn handle_of(agent_id: &str) -> String {
    let lower = agent_id.to_ascii_lowercase();
    let start = lower.len().saturating_sub(6);
    lower[start..].to_string()
}

/// Name of the copy that keeps a losing local version: `name (conflict <handle>).ext`.
#[must_use]
pub fn conflict_name(path: &str, handle: &str) -> String {
    let (dir, name) = path.rsplit_once('/').map_or(("", path), |(d, n)| (d, n));
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (name, ""),
    };
    let file = format!("{stem} (conflict {handle}){ext}");
    if dir.is_empty() {
        file
    } else {
        format!("{dir}/{file}")
    }
}

/// The outcome of [`Syncer::write_local`].
#[derive(Debug, PartialEq, Eq)]
enum Written {
    Done,
    /// The path is unusable; nothing was written.
    Unusable,
    /// The target no longer matched the expectation; nothing was written.
    Changed,
}

fn local_sha(file: Option<&FileRead>) -> Option<String> {
    file.map(|f| sha_hex(&f.bytes))
}

impl Syncer {
    /// Applies every server change after the cursor to disk; returns how many files changed.
    pub async fn pull(&mut self) -> Result<usize, SyncError> {
        let Some(agent) = self.default_agent() else {
            tracing::debug!("no agent on this VM yet: nothing to pull for");
            return Ok(0);
        };
        let mut applied = 0;
        loop {
            let res = self
                .api
                .list(ListSharedChangesRequest {
                    user_id: self.cfg.user_id.clone(),
                    vm_id: self.cfg.vm_id.clone(),
                    agent_id: agent.clone(),
                    cursor: self.cursor.clone(),
                    limit: PAGE_LIMIT,
                })
                .await?;
            let empty = res.changes.is_empty();
            for change in res.changes {
                // A pull that restores a whole disk runs far longer than the stale threshold:
                // only a change written to disk tells health the sync is getting somewhere. A
                // list that succeeds while every apply keeps failing is not progress.
                if self.apply_counted(change).await? {
                    applied += 1;
                    self.health.progress(Instant::now());
                }
            }
            let advanced = !res.next_cursor.is_empty() && res.next_cursor != self.cursor;
            if advanced {
                self.cursor = res.next_cursor;
                // The cursor moving past a page is progress too (a page of changes already
                // known or skipped).
                self.health.progress(Instant::now());
            }
            // Persist after every page so a crash resumes there, never before a failed file.
            if advanced || applied > 0 {
                self.persist().await?;
            }
            if empty || !advanced {
                return Ok(applied);
            }
        }
    }

    async fn apply_change(&mut self, change: SharedFileChange) -> Result<bool, SyncError> {
        let Some(file) = change.file else {
            return Ok(false);
        };
        let rel = file.path.clone();
        if let Err(e) = self.abs(&rel) {
            tracing::warn!(error = %e, "ignoring change with an unsafe path");
            return Ok(false);
        }
        if change.deleted {
            return self.apply_tombstone(file);
        }
        let record = Known {
            version: file.version,
            sha256: file.sha256.clone(),
        };
        if self.known.get(&rel) == Some(&record) {
            // Already applied here (listed again by a relist, or the echo of this VM's own
            // write): a different local file is an edit not pushed yet, not a conflict.
            return Ok(false);
        }
        let mut local_file = match self.read_for_pull(&rel)? {
            Ok(f) => f,
            Err(why) => return Ok(self.skip_remote(rel, record, why)),
        };
        if local_sha(local_file.as_ref()).as_deref() == Some(file.sha256.as_str()) {
            self.diverged.remove(&rel);
            self.known.insert(rel, record);
            return Ok(false);
        }
        if change.download_url.is_empty() {
            return Ok(self.skip_remote(rel, record, "change has no download URL"));
        }
        let bytes = self.store.download(&change.download_url).await?;
        if sha_hex(&bytes) != file.sha256 {
            return Err(SyncError::Protocol(format!("checksum mismatch for {rel}")));
        }
        // The local file may change while the object downloads: the write only replaces what
        // was read, and a changed file is read (and kept as a conflict copy) once more.
        for retry in [false, true] {
            if retry {
                local_file = match self.read_for_pull(&rel)? {
                    Ok(f) => f,
                    Err(why) => return Ok(self.skip_remote(rel, record, why)),
                };
                if local_sha(local_file.as_ref()).as_deref() == Some(file.sha256.as_str()) {
                    self.diverged.remove(&rel);
                    self.known.insert(rel, record);
                    return Ok(false);
                }
            }
            if let Some(local) = &local_file {
                if !self.keep_if_diverged(&rel, local).await? {
                    // The diverged local version could not be saved: do not overwrite it.
                    return Ok(self.skip_remote(rel, record, "local conflict copy not kept"));
                }
            }
            let expect = local_sha(local_file.as_ref()).map_or(Expect::Absent, Expect::Sha);
            match self.write_local(&rel, &bytes, expect)? {
                Written::Done => {
                    self.debouncer.cancel_deleted(&rel);
                    self.diverged.remove(&rel);
                    self.known.insert(rel, record);
                    return Ok(true);
                }
                Written::Unusable => {
                    return Ok(self.skip_remote(rel, record, "local write refused"));
                }
                Written::Changed => {}
            }
        }
        Ok(self.skip_remote(rel, record, "local file changed during the download"))
    }

    /// Reads the local `rel`; `Ok(Err(why))` when it cannot be synced and is left as it is.
    fn read_for_pull(
        &self,
        rel: &str,
    ) -> Result<Result<Option<FileRead>, &'static str>, SyncError> {
        match safe_fs::read_file(&self.cfg.root, rel, MAX_FILE_BYTES) {
            Ok(f) => Ok(Ok(f)),
            Err(e) if e.kind() == ErrorKind::FileTooLarge => {
                // Too large to read or to save as a conflict copy: the local file is left as
                // it is.
                Ok(Err("local file too large to sync"))
            }
            Err(e)
                if safe_fs::is_unusable_path(&e)
                    || e.kind() == ErrorKind::InvalidInput
                    || e.raw_os_error() == Some(libc::ENXIO) =>
            {
                // A symlink, FIFO, socket or device at a synced path: the agent's entry is left
                // alone and never followed as root, and the pull goes on rather than stalling
                // on this change forever.
                Ok(Err("not a regular file in a synced path"))
            }
            Err(e) => Err(e.into()),
        }
    }

    /// Keeps `local` as a conflict copy when it is not the version this VM last synced for
    /// `rel`. Returns `false` when it had to be kept and was saved nowhere.
    async fn keep_if_diverged(&mut self, rel: &str, local: &FileRead) -> Result<bool, SyncError> {
        let based_on = self.known.get(rel).map(|k| k.sha256.as_str());
        if based_on == Some(sha_hex(&local.bytes).as_str()) {
            return Ok(true);
        }
        self.keep_conflict_copy(rel, &local.bytes, local.uid).await
    }

    /// Records that the server version `record` of `rel` was not applied locally, so that a
    /// later local write cannot overwrite it (the pull cursor moves past it). Returns `false`
    /// (nothing applied).
    fn skip_remote(&mut self, rel: String, record: Known, why: &str) -> bool {
        tracing::warn!(
            path = rel,
            version = record.version,
            why,
            "local apply skipped: server version kept as diverged"
        );
        self.diverged.insert(rel, record);
        false
    }

    /// Saves the diverged local version of `rel` as a conflict copy: uploaded under the first
    /// free conflict name, then written locally under it when that name is usable. Returns
    /// `false` when it was saved nowhere (the server refuses the copy or no name is free, or no
    /// agent to upload as and an unusable local name); the local `rel` then still holds it.
    async fn keep_conflict_copy(
        &mut self,
        rel: &str,
        bytes: &[u8],
        owner: u32,
    ) -> Result<bool, SyncError> {
        let Some(agent) = self.attribute(Some(owner), rel) else {
            let copy = conflict_name(rel, "local");
            let kept = self.write_local(&copy, bytes, Expect::Absent)? == Written::Done;
            if kept {
                tracing::warn!(
                    path = copy,
                    "conflict copy kept locally: no agent to upload as"
                );
            }
            return Ok(kept);
        };
        let Some(copy) = self
            .upload_conflict_copy(rel, &agent, bytes.to_vec(), false)
            .await?
        else {
            return Ok(false);
        };
        // The server holds the copy, so a local name that cannot be written (or was taken
        // meanwhile) loses nothing.
        self.write_local(&copy, bytes, Expect::Absent)?;
        Ok(true)
    }

    /// Uploads `bytes` as a conflict copy of `rel`: `name (conflict <handle>).ext`, or the next
    /// free `name (conflict <handle> <n>).ext`. A copy is only ever created (expected version
    /// 0), never replaced, and a name that is known, diverged or present locally is passed
    /// over, so no other version under that name is overwritten. A known copy with the same
    /// content is reused only when `reuse` is set: by a push, whose `rel` still holds the bytes
    /// locally. A pull is about to overwrite `rel`, and the copy's deletion may be on its way in
    /// the same page, so it always makes a fresh copy.
    /// Returns `None` when no copy was uploaded because the server refuses it for good (too
    /// large, name too long, over quota, ...) or no name is free; an error only when a later
    /// try may succeed.
    pub(super) async fn upload_conflict_copy(
        &mut self,
        rel: &str,
        agent: &str,
        bytes: Vec<u8>,
        reuse: bool,
    ) -> Result<Option<String>, SyncError> {
        let handle = handle_of(agent);
        let sha256 = sha_hex(&bytes);
        for n in 1..=COPY_NAMES {
            let tag = if n == 1 {
                handle.clone()
            } else {
                format!("{handle} {n}")
            };
            let copy = conflict_name(rel, &tag);
            if self.diverged.contains_key(&copy) {
                continue;
            }
            match self.known.get(&copy) {
                Some(k) if reuse && k.sha256 == sha256 => return Ok(Some(copy)),
                Some(_) => continue,
                None => {}
            }
            if let Ok(Some(_)) = safe_fs::open_read(&self.cfg.root, &copy) {
                continue;
            }
            match self.push_bytes(&copy, agent, bytes.clone(), Some(0)).await {
                Ok(Pushed::Done) => return Ok(Some(copy)),
                Ok(_) => {}
                Err(e) if e.is_refused() => {
                    tracing::warn!(path = rel, copy, error = %e, "conflict copy refused");
                    return Ok(None);
                }
                Err(e) => return Err(e),
            }
        }
        tracing::warn!(path = rel, "no free conflict copy name");
        Ok(None)
    }

    /// Writes `bytes` to `rel` as root, atomically, group-writable, when `rel` is still what
    /// `expect` says. `Unusable` when the path is unusable (a symlink, a directory or other
    /// non-file in the way, a name too long) and the write was skipped.
    fn write_local(&self, rel: &str, bytes: &[u8], expect: Expect) -> Result<Written, SyncError> {
        self.abs(rel)?;
        let written = safe_fs::write_file_if(
            &self.cfg.root,
            rel,
            bytes,
            FILE_MODE,
            DIR_MODE,
            self.cfg.gid,
            expect,
        );
        match written {
            Ok(()) => Ok(Written::Done),
            Err(e) if safe_fs::is_changed(&e) => {
                tracing::warn!(path = rel, "local file changed: local write skipped");
                Ok(Written::Changed)
            }
            Err(e) if safe_fs::is_unusable_path(&e) => {
                tracing::warn!(path = rel, error = %e, "unusable synced path: local write skipped");
                Ok(Written::Unusable)
            }
            Err(e) => Err(e.into()),
        }
    }

    /// Pulls and logs the outcome; whether the pull went through.
    pub(super) async fn pull_logged(&mut self, why: &str) -> bool {
        match self.pull().await {
            Ok(0) => tracing::debug!(why, "shared pull: nothing new"),
            Ok(n) => tracing::info!(why, files = n, "shared pull applied changes"),
            Err(e) => {
                tracing::warn!(why, error = %e, "shared pull failed");
                return false;
            }
        }
        true
    }
}
