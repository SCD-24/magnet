use guard_proto::computer::v1::{DeleteSharedFileRequest, MoveSharedFileRequest};

use super::nfc;
use crate::sync::events::under;
use crate::sync::state::Known;
use crate::sync::{safe_fs, SyncError, Syncer};

impl Syncer {
    fn known_under(&self, dir: &str) -> Vec<(String, i32)> {
        self.known
            .iter()
            .filter(|(p, _)| under(p, dir))
            .map(|(p, k)| (p.clone(), k.version))
            .collect()
    }

    fn delete_request(&self, path: &str, version: i32, agent: &str) -> DeleteSharedFileRequest {
        DeleteSharedFileRequest {
            user_id: self.cfg.user_id.clone(),
            vm_id: self.cfg.vm_id.clone(),
            agent_id: agent.to_string(),
            path: path.to_string(),
            expected_version: Some(version),
        }
    }

    /// Whether `rel` is on disk, looked up without following symlinks; a path an agent made
    /// unusable (a symlink in it) counts as gone. A regular file with several links is there
    /// (the sync only refuses to read it): a delete event for its path, which `ln -f` or a
    /// replace by link makes, must not delete the server copy.
    fn exists_locally(&self, rel: &str) -> Result<bool, SyncError> {
        self.abs(rel)?;
        match safe_fs::open_read(&self.cfg.root, rel) {
            Ok(found) => Ok(found.is_some()),
            Err(e) if safe_fs::is_multiply_linked_err(&e) => Ok(true),
            Err(e) if safe_fs::is_unusable_path(&e) => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    pub(in crate::sync) async fn remove(
        &mut self,
        rel: &str,
        uid: Option<u32>,
    ) -> Result<(), SyncError> {
        let norm = nfc(rel);
        let targets = self.known_under(&norm);
        if targets.is_empty() || self.exists_locally(rel)? || self.exists_locally(&norm)? {
            // Never synced, or recreated since: a write event covers it.
            return Ok(());
        }
        for (path, version) in targets {
            let Some(agent) = self.attribute(uid, &path) else {
                tracing::warn!(path, "no agent to attribute the delete to: not sent");
                return Ok(());
            };
            self.remove_one(&path, version, &agent).await?;
            // Saved per file, so a failure later in a directory keeps the deletes done so far.
            self.persist().await?;
        }
        Ok(())
    }

    async fn remove_one(&mut self, path: &str, version: i32, agent: &str) -> Result<(), SyncError> {
        match self
            .api
            .delete(self.delete_request(path, version, agent))
            .await
        {
            Ok(()) => {}
            Err(e) if e.is_not_found() => {}
            Err(e) if e.is_version_conflict() => {
                // Someone changed it after our last look: the newer version wins and the
                // pull brings the file back.
                self.pull().await?;
                return Ok(());
            }
            Err(e) => return Err(e),
        }
        self.known.remove(path);
        Ok(())
    }

    pub(in crate::sync) async fn rename(
        &mut self,
        from: &str,
        to: &str,
        uid: Option<u32>,
    ) -> Result<(), SyncError> {
        let from = &nfc(from);
        let targets = self.known_under(from);
        if targets.is_empty() {
            // Moved in from outside the synced tree (or never synced): it is new here.
            return self.upload(to, uid).await;
        }
        let to = &self.normalize_on_disk(to)?;
        for (old, version) in targets {
            let new = format!("{to}{}", &old[from.len()..]);
            let Some(agent) = self.attribute_move(uid, &old, &new) else {
                tracing::warn!(path = from, "no agent to attribute the rename to: not sent");
                return Ok(());
            };
            self.rename_one(&old, &new, version, &agent, uid).await?;
            // Saved per file, so a failure later in a directory keeps the moves done so far.
            self.persist().await?;
        }
        Ok(())
    }

    async fn rename_one(
        &mut self,
        old: &str,
        new: &str,
        version: i32,
        agent: &str,
        uid: Option<u32>,
    ) -> Result<(), SyncError> {
        let req = MoveSharedFileRequest {
            user_id: self.cfg.user_id.clone(),
            vm_id: self.cfg.vm_id.clone(),
            agent_id: agent.to_string(),
            from: old.to_string(),
            to: new.to_string(),
            expected_version: Some(version),
        };
        match self.api.move_file(req).await {
            Ok(file) => {
                // The server now holds the moved file at `new`, and nothing at `old`: any
                // version there this VM never applied is gone.
                self.diverged.remove(old);
                self.diverged.remove(new);
                self.known.remove(old);
                self.known.insert(
                    new.to_string(),
                    Known {
                        version: file.version,
                        sha256: file.sha256,
                    },
                );
                Ok(())
            }
            Err(e) if e.is_not_found() => {
                self.known.remove(old);
                self.upload(new, uid).await
            }
            Err(e) if e.is_version_conflict() => {
                // The old name changed on the server: it wins and comes back with the
                // pull; the renamed file is uploaded as a new one.
                self.pull().await?;
                self.upload(new, uid).await
            }
            Err(e) if e.is_already_exists() => {
                self.rename_onto_taken(old, new, version, agent).await
            }
            Err(e) => Err(e),
        }
    }

    /// Renames `old` onto `new`, a name the server already holds: the renamed file is written
    /// there without overwriting a server version this VM has not seen (that version wins and
    /// the renamed content becomes a conflict copy). The old name goes only once the renamed
    /// content is on the server.
    async fn rename_onto_taken(
        &mut self,
        old: &str,
        new: &str,
        version: i32,
        agent: &str,
    ) -> Result<(), SyncError> {
        if !self.push_guarded(new, agent).await? {
            // The renamed content is on this VM's disk only: the old name keeps it on the server.
            tracing::warn!(
                from = old,
                to = new,
                "renamed file not saved on the server: old name kept there"
            );
            return Ok(());
        }
        match self
            .api
            .delete(self.delete_request(old, version, agent))
            .await
        {
            Ok(()) => {}
            Err(e) if e.is_not_found() || e.is_version_conflict() => {}
            Err(e) => return Err(e),
        }
        self.known.remove(old);
        Ok(())
    }
}
