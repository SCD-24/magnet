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

#[must_use]
pub fn handle_of(agent_id: &str) -> String {
    let lower = agent_id.to_ascii_lowercase();
    let start = lower.len().saturating_sub(6);
    lower[start..].to_string()
}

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

#[derive(Debug, PartialEq, Eq)]
enum Written {
    Done,
    Unusable,
    Changed,
}

fn local_sha(file: Option<&FileRead>) -> Option<String> {
    file.map(|f| sha_hex(&f.bytes))
}

impl Syncer {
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
                if self.apply_counted(change).await? {
                    applied += 1;
                    self.health.progress(Instant::now());
                }
            }
            let advanced = !res.next_cursor.is_empty() && res.next_cursor != self.cursor;
            if advanced {
                self.cursor = res.next_cursor;
                self.health.progress(Instant::now());
            }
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

    fn read_for_pull(
        &self,
        rel: &str,
    ) -> Result<Result<Option<FileRead>, &'static str>, SyncError> {
        match safe_fs::read_file(&self.cfg.root, rel, MAX_FILE_BYTES) {
            Ok(f) => Ok(Ok(f)),
            Err(e) if e.kind() == ErrorKind::FileTooLarge => {
                Ok(Err("local file too large to sync"))
            }
            Err(e)
                if safe_fs::is_unusable_path(&e)
                    || e.kind() == ErrorKind::InvalidInput
                    || e.raw_os_error() == Some(libc::ENXIO) =>
            {
                Ok(Err("not a regular file in a synced path"))
            }
            Err(e) => Err(e.into()),
        }
    }

    async fn keep_if_diverged(&mut self, rel: &str, local: &FileRead) -> Result<bool, SyncError> {
        let based_on = self.known.get(rel).map(|k| k.sha256.as_str());
        if based_on == Some(sha_hex(&local.bytes).as_str()) {
            return Ok(true);
        }
        self.keep_conflict_copy(rel, &local.bytes, local.uid).await
    }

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
        self.write_local(&copy, bytes, Expect::Absent)?;
        Ok(true)
    }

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
