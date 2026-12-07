//! A change the server refuses for scope must not leave the VM and the server apart.
//!
//! - A refused **write** is moved to `agents/<writer>/misplaced/<its path>`, which syncs like
//!   any file; an earlier file there is never replaced (`name (2).ext`, ...). The server's
//!   version of the old path, if it has one, is pulled back.
//! - A refused **move** is the same for the file at the new name (one already in the writer's
//!   folder stays and is uploaded), and the old name is pulled back.
//! - A refused **delete** pulls the file back. A refused directory move or delete covers every
//!   file of it that was not sent.
//! - A file in the writer's own folder is never moved (no loop). A write no agent can be
//!   credited with is never sent, so it is never refused and stays where it is.
//!
//! The move is a copy and a conditional remove through `safe_fs`: symlinks are never followed,
//! and the file at the new place is group-writable like every synced file, owned by the daemon.

mod record;
#[cfg(test)]
mod tests;

use std::io;

use tokio::time::Instant;

use super::attribution::own_folder;
use super::events::under;
use super::push::nfc;
use super::safe_fs::{self, Expect};
use super::{sha_hex, FsChange, FsEvent, Syncer, COPY_NAMES, DIR_MODE, FILE_MODE, MAX_FILE_BYTES};
pub(super) use record::{recording, Refusals};
use record::{Op, Refusal};

/// The folder of the writer's own folder that receives refused files.
const MISPLACED_DIR: &str = "misplaced";

/// `path` for the first try, then `name (n).ext`.
fn numbered(path: &str, n: u32) -> String {
    if n == 1 {
        return path.to_string();
    }
    let start = path.rfind('/').map_or(0, |i| i + 1);
    let dot = match path[start..].rfind('.') {
        Some(i) if i > 0 => start + i,
        _ => path.len(),
    };
    format!("{} ({n}){}", &path[..dot], &path[dot..])
}

/// The agent of a refused move or delete of a file under `dir`.
fn sender_under(refused: &[Refusal], dir: &str) -> Option<String> {
    refused.iter().find_map(|r| match &r.op {
        Op::Move { from: old, .. } | Op::Delete { path: old } => {
            under(old, dir).then(|| r.agent.clone())
        }
        Op::Write { .. } => None,
    })
}

/// The change of `old`, a file under `dir`, when `dir` was moved to `to` or deleted (`None`).
fn unsent_op(old: &str, dir: &str, to: Option<&str>) -> Op {
    match to {
        Some(to) => Op::Move {
            from: old.to_string(),
            to: format!("{to}{}", &old[dir.len()..]),
        },
        None => Op::Delete {
            path: old.to_string(),
        },
    }
}

impl Syncer {
    /// Handles the scope refusals recorded so far; `change` is the event that met them, when one
    /// did. Uploads of what was moved are queued at `now`.
    pub(super) async fn relocate_refused(&mut self, change: Option<&FsChange>, now: Instant) {
        let refused = self.refusals.take();
        let mut restore = false;
        for refusal in self.with_unsent(refused, change) {
            restore |= self.settle_refusal(&refusal, now);
        }
        if restore {
            self.restore_server_copies().await;
        }
    }

    /// A directory move or delete stops at its first refusal: adds every other file of it that
    /// the server still holds under the old name.
    fn with_unsent(&self, mut refused: Vec<Refusal>, change: Option<&FsChange>) -> Vec<Refusal> {
        let (dir, to) = match change {
            Some(FsChange::Moved { from, to }) => (nfc(from), Some(nfc(to))),
            Some(FsChange::Deleted { path }) => (nfc(path), None),
            _ => return refused,
        };
        let Some(agent) = sender_under(&refused, &dir) else {
            return refused;
        };
        for old in self.known.keys().filter(|p| under(p, &dir)) {
            let unsent = Refusal {
                agent: agent.clone(),
                op: unsent_op(old, &dir, to.as_deref()),
            };
            if !refused.contains(&unsent) {
                refused.push(unsent);
            }
        }
        refused
    }

    /// Acts on one refusal; returns whether a server version must be pulled back.
    fn settle_refusal(&mut self, refusal: &Refusal, now: Instant) -> bool {
        let agent = &refusal.agent;
        match &refusal.op {
            Op::Write { path } => self.move_aside(path, agent, now) && self.forget_server(path),
            Op::Move { from, to } => {
                if to.starts_with(&own_folder(agent)) {
                    self.queue_upload(to.clone(), now);
                } else {
                    self.move_aside(to, agent, now);
                }
                self.forget_server(from)
            }
            Op::Delete { path } => {
                tracing::warn!(path, agent, "delete refused for scope: restoring the file");
                self.forget_server(path)
            }
        }
    }

    /// Forgets what is recorded of the server's `path`, so a pull applies it again; returns
    /// whether the server had a version there.
    fn forget_server(&mut self, path: &str) -> bool {
        let known = self.known.remove(path).is_some();
        let diverged = self.diverged.remove(path).is_some();
        known || diverged
    }

    /// Moves the refused `path` into the `misplaced` folder of `agent` and queues its upload;
    /// returns whether `path` was freed.
    fn move_aside(&mut self, path: &str, agent: &str, now: Instant) -> bool {
        let own = own_folder(agent);
        if path.starts_with(&own) {
            tracing::warn!(
                path,
                agent,
                "refused inside the writer's folder: left in place"
            );
            return false;
        }
        let target = format!("{own}{MISPLACED_DIR}/{path}");
        match self.relocate_file(path, &target) {
            Ok(Some((moved_to, freed))) => self.moved_aside(path, agent, moved_to, freed, now),
            Ok(None) => false,
            Err(e) => {
                tracing::warn!(path, agent, error = %e, "write refused for scope: left in place");
                false
            }
        }
    }

    /// Logs the move of the refused `path` to `moved_to` and queues the upload; returns `freed`.
    fn moved_aside(
        &mut self,
        path: &str,
        agent: &str,
        moved_to: String,
        freed: bool,
        now: Instant,
    ) -> bool {
        tracing::warn!(
            path,
            agent,
            moved_to,
            freed,
            "write refused for scope: moved"
        );
        self.forget_kept_local(path);
        self.queue_upload(moved_to, now);
        freed
    }

    /// Copies `path` to the first free name from `target`, then removes it if still unchanged.
    /// Returns the name used and whether `path` was removed; `None` when there is no file.
    fn relocate_file(&self, path: &str, target: &str) -> io::Result<Option<(String, bool)>> {
        let Some(read) = safe_fs::read_file(&self.cfg.root, path, MAX_FILE_BYTES)? else {
            return Ok(None);
        };
        let moved_to = self.create_free(target, &read.bytes)?;
        let freed = safe_fs::remove_file_if(&self.cfg.root, path, &sha_hex(&read.bytes))?;
        Ok(Some((moved_to, freed)))
    }

    /// Creates `bytes` under `target` or a numbered form of it that neither this VM's disk nor
    /// the server (as recorded here) holds.
    fn create_free(&self, target: &str, bytes: &[u8]) -> io::Result<String> {
        for n in 1..=COPY_NAMES {
            let name = numbered(target, n);
            if self.known.contains_key(&name) || self.diverged.contains_key(&name) {
                continue;
            }
            let written = safe_fs::write_file_if(
                &self.cfg.root,
                &name,
                bytes,
                FILE_MODE,
                DIR_MODE,
                self.cfg.gid,
                Expect::Absent,
            );
            match written {
                Ok(()) => return Ok(name),
                Err(e) if safe_fs::is_changed(&e) => {}
                Err(e) => return Err(e),
            }
        }
        Err(io::ErrorKind::AlreadyExists.into())
    }

    /// Queues the upload of `path`: the daemon's own writes raise no event. Without a uid it is
    /// credited to the agent whose folder holds it.
    fn queue_upload(&mut self, path: String, now: Instant) {
        let change = FsChange::Written { path };
        self.debouncer.push(FsEvent { change, uid: None }, now);
    }

    /// Lists the feed from the start, which applies every forgotten version again. A failed
    /// pull leaves the cursor empty, so the next one does it.
    async fn restore_server_copies(&mut self) {
        self.cursor.clear();
        if let Err(e) = self.persist().await {
            tracing::warn!(error = %e, "shared state not saved before restoring");
        }
        self.pull_logged("restore").await;
    }
}
