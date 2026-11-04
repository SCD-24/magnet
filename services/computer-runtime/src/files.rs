//! `ExecuteFileAction`: the `files@1` tool (read, list, write, delete) on the agent's own folder
//! `agents/<agent_id>/` of the user's shared folder. `read` and `list` also accept a path with a
//! single leading `/`, relative to the user's whole shared root (other agents' folders included;
//! results then show `/`-prefixed paths, but only while the agent's live computer settings give
//! it shared files: an isolated agent with `shared_enabled` off gets `path_outside_agent_folder`);
//! `write` and `delete` never leave the agent's folder. `view` reads a chat attachment by pinned
//! reference (see [`attachment`]); `read` and `list` never show the `uploads/` it lives in.
//! The runtime re-checks the Policy Guard's
//! decision exactly as for computer actions (same refusal reasons, claim and audit events, and
//! the same refusal while the user holds the input lock) but needs no VM. Expected failures
//! (`not_found`, `version_conflict`, `quota_exceeded`, `too_large`, `not_text`,
//! `path_outside_agent_folder`, `attachment_refused`, `image_too_large`) are returned as `{"error": code}` results so the model can act
//! on them.

// `tonic::Status` is the error type of every gRPC-facing call.
#![allow(clippy::result_large_err)]

mod access;
mod attachment;
mod fail;
mod mem;
mod parse;
mod store;
#[cfg(test)]
mod tests;
mod text;

use std::sync::Arc;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tonic::Status;

use crate::clock::Clock;
use crate::control::Control;
use crate::execute::{finish_durably, release_claim, ActionRequest, ActionStore, Claim};
use crate::presign::rfc3339;
use crate::settings::SettingsStore;
use crate::shared::{Caller, ObjectStore, SharedError};

pub use attachment::{
    is_upload, pinned_refs, refuse_upload, AttachmentSource, PinnedRef, ATTACHMENT_REFUSED,
    IMAGE_TOO_LARGE, MAX_IMAGE_BASE64_CHARS, MAX_IMAGE_BYTES, RESERVED_PATH, UPLOADS_PREFIX,
};
use fail::{backend, persisted, Fail};
pub use mem::{MemFileEvent, MemFiles, MemObjects};
pub use parse::{action_of, folder_of, Action};
use parse::{rel_of, scope, scope_list, scope_read, shown};
pub use store::{FileLimits, FileStore, FileWrite, Removed, Written};
use text::text_result;

/// Prefix of the tool references this module executes.
pub const TOOL_PREFIX: &str = "files@1:";
/// Largest `content` of a write (256 KiB).
pub const MAX_WRITE_BYTES: usize = 256 * 1024;
/// Largest object a read fetches (1 MiB).
pub const MAX_FETCH_BYTES: usize = 1024 * 1024;
/// Most characters one read returns.
pub const MAX_READ_CHARS: usize = 8_000;
/// Most entries one list returns.
pub const LIST_PAGE: usize = 100;
/// Event appended when a file is created.
pub const EVENT_CREATED: &str = "shared_file.created";
/// Event appended when a file is replaced.
pub const EVENT_UPDATED: &str = "shared_file.updated";
/// Event appended when a file is deleted.
pub use crate::shared::EVENT_DELETED;
/// Error code: the path leaves the agent's folder.
pub const PATH_OUTSIDE: &str = "path_outside_agent_folder";

/// How an execution ended.
#[derive(Debug, Clone, PartialEq)]
pub enum FileOutcome {
    /// The action ran; the value is its result or `{"error": code}`.
    Result(Value),
    /// An earlier call already ran it; the recorded redacted summary.
    Replayed(String),
}

fn content_type_for(path: &str) -> &'static str {
    let md = std::path::Path::new(path)
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("md"));
    if md {
        "text/markdown"
    } else {
        "text/plain"
    }
}

/// Executes `files@1` actions.
pub struct FileActions {
    actions: Arc<dyn ActionStore>,
    files: Arc<dyn FileStore>,
    objects: Option<Arc<dyn ObjectStore>>,
    control: Arc<Control>,
    clock: Arc<dyn Clock>,
    settings: Arc<dyn SettingsStore>,
    limits: FileLimits,
}

impl FileActions {
    /// Creates the executor; without `objects` every call fails with `UNAVAILABLE`. `control` is
    /// the lifecycle's control service, so a user hold refuses file actions too.
    #[must_use]
    pub fn new(
        actions: Arc<dyn ActionStore>,
        files: Arc<dyn FileStore>,
        objects: Option<Arc<dyn ObjectStore>>,
        control: Arc<Control>,
        clock: Arc<dyn Clock>,
        settings: Arc<dyn SettingsStore>,
        limits: FileLimits,
    ) -> Self {
        Self {
            actions,
            files,
            objects,
            control,
            clock,
            settings,
            limits,
        }
    }

    /// Carries out `action` for `req.agent_id`, but only under an action token verified on
    /// arrival that had not expired, for a decision neither superseded nor executed before, and the user
    /// must not hold the input lock (a pending request does not block). A refusal
    /// executes nothing and is audited. A backend failure before anything was persisted (a read,
    /// a list, or storing the new object) releases the claim, so the same request may retry. A
    /// failure of the write or remove transaction (its commit may have landed) or a missing
    /// object fails the call and consumes the decision (`execution_failed`). A result, expected
    /// failures included, consumes the decision and is recorded durably: when it cannot be, the
    /// call answers `INTERNAL` (`audit_not_recorded`) instead of the result. A decision that already executed is not run again: the call answers
    /// [`FileOutcome::Replayed`].
    /// `UNAVAILABLE` (`files_unavailable`) without an object store, before anything is claimed.
    pub async fn execute(
        &self,
        req: &ActionRequest,
        action: &Action,
    ) -> Result<FileOutcome, Status> {
        let objects = self
            .objects
            .as_ref()
            .ok_or_else(|| Status::unavailable("files_unavailable"))?;
        let held = self
            .control
            .get(&req.user_id, &req.agent_id)
            .await?
            .state
            .blocks_agent();
        let now = self.clock.now_secs();
        let claim_id = match self.actions.claim(req, held, now).await? {
            Ok(Claim::Run(claim_id)) => claim_id,
            Ok(Claim::Executed(summary)) => return Ok(FileOutcome::Replayed(summary)),
            Err(reason) => return Err(reason.status()),
        };
        let result = match self.perform(objects.as_ref(), req, action).await {
            Ok(v) => v,
            Err(Fail::Expected(code)) => json!({ "error": code }),
            Err(Fail::Backend(e)) => {
                release_claim(self.actions.as_ref(), req, &claim_id, self.clock.now_secs()).await;
                return Err(e.into());
            }
            Err(Fail::Consumed(e)) => {
                // A missing audit is logged by `finish_durably`; the call answers the failure.
                let _ = finish_durably(
                    self.actions.as_ref(),
                    req,
                    &claim_id,
                    false,
                    None,
                    self.clock.now_secs(),
                )
                .await;
                return Err(e.into());
            }
        };
        finish_durably(
            self.actions.as_ref(),
            req,
            &claim_id,
            true,
            None,
            self.clock.now_secs(),
        )
        .await?;
        Ok(FileOutcome::Result(result))
    }

    async fn perform(
        &self,
        objects: &dyn ObjectStore,
        req: &ActionRequest,
        action: &Action,
    ) -> Result<Value, Fail> {
        let agent = req.agent_id.as_str();
        let caller = Caller {
            user_id: req.user_id.clone(),
            vm_id: String::new(),
            agent_id: req.agent_id.clone(),
        };
        match action {
            Action::Read {
                path,
                offset,
                max_chars,
            } => self.read(objects, &caller, path, *offset, *max_chars).await,
            Action::View {
                pin,
                offset,
                max_chars,
            } => self.view(objects, req, pin, (*offset, *max_chars)).await,
            Action::List { prefix, cursor } => self.list(&caller, prefix, cursor.as_deref()).await,
            Action::Write {
                path,
                content,
                expected_version,
            } => {
                let full = scope(agent, path)?;
                self.write(objects, &caller, &full, content, *expected_version)
                    .await
            }
            Action::Delete {
                path,
                expected_version,
            } => {
                let full = scope(agent, path)?;
                let removed = self
                    .files
                    .remove(&caller, &full, *expected_version)
                    .await
                    .map_err(persisted)?;
                if let Some(key) = &removed.discard {
                    self.discard(objects, key).await;
                }
                Ok(json!({ "path": rel_of(agent, &removed.file.path), "deleted": true }))
            }
        }
    }

    async fn read(
        &self,
        objects: &dyn ObjectStore,
        caller: &Caller,
        path: &str,
        offset: usize,
        max_chars: usize,
    ) -> Result<Value, Fail> {
        let (full, shared) = scope_read(&caller.agent_id, path)?;
        self.guard_root(caller, shared).await?;
        if is_upload(&full) {
            return Err(PATH_OUTSIDE.into());
        }
        let file = self
            .files
            .get(&caller.user_id, &full)
            .await?
            .ok_or("not_found")?;
        if usize::try_from(file.size_bytes).map_or(true, |n| n > MAX_FETCH_BYTES) {
            return Err("not_text".into());
        }
        let bytes = objects
            .get_object(&file.object_key, MAX_FETCH_BYTES, self.clock.now_secs())
            .await
            .map_err(backend)?
            .ok_or(Fail::Consumed(SharedError::ObjectMissing))?;
        let path = shown(&caller.agent_id, shared, &file.path);
        text_result(&path, &file, bytes, offset, max_chars)
    }

    async fn list(
        &self,
        caller: &Caller,
        prefix: &str,
        cursor: Option<&str>,
    ) -> Result<Value, Fail> {
        let agent = caller.agent_id.as_str();
        let (full_prefix, shared) = scope_list(agent, prefix)?;
        self.guard_root(caller, shared).await?;
        let after = match cursor {
            Some(c) if !c.is_empty() => Some(scope_read(agent, c)?.0),
            _ => None,
        };
        let limit = i64::try_from(LIST_PAGE + 1).unwrap_or(i64::MAX);
        let mut rows = self
            .listed_files(&caller.user_id, &full_prefix, after.as_deref(), limit)
            .await?;
        let more = rows.len() > LIST_PAGE;
        rows.truncate(LIST_PAGE);
        let next_cursor = more
            .then(|| rows.last().map(|f| shown(agent, shared, &f.path)))
            .flatten();
        let files: Vec<Value> = rows
            .iter()
            .map(|f| {
                json!({
                    "path": shown(agent, shared, &f.path),
                    "size_bytes": f.size_bytes,
                    "version": f.version,
                    "updated_at": rfc3339(f.updated_at_micros.div_euclid(1_000_000)),
                })
            })
            .collect();
        Ok(json!({ "files": files, "next_cursor": next_cursor }))
    }

    async fn write(
        &self,
        objects: &dyn ObjectStore,
        caller: &Caller,
        full: &str,
        content: &str,
        expected_version: Option<i32>,
    ) -> Result<Value, Fail> {
        if content.len() > MAX_WRITE_BYTES {
            return Err("too_large".into());
        }
        let size_bytes = i64::try_from(content.len()).unwrap_or(i64::MAX);
        let content_type = content_type_for(full);
        let object_key = format!("shared/{}/{}", caller.user_id, ulid::Ulid::new());
        objects
            .put_object(
                &object_key,
                content.as_bytes().to_vec(),
                content_type,
                self.clock.now_secs(),
            )
            .await
            .map_err(backend)?;
        let write = FileWrite {
            path: full.to_string(),
            folder: folder_of(&caller.agent_id),
            object_key: object_key.clone(),
            sha256: hex::encode(Sha256::digest(content.as_bytes())),
            size_bytes,
            content_type: content_type.to_string(),
            expected_version,
            folder_quota: self.limits.agent_quota,
            user_quota: self.limits.user_quota,
        };
        match self.files.write(caller, &write).await {
            Ok(done) => {
                if let Some(old) = &done.discard {
                    self.discard(objects, old).await;
                }
                Ok(json!({
                    "path": rel_of(&caller.agent_id, &done.file.path),
                    "version": done.file.version,
                    "size_bytes": done.file.size_bytes,
                }))
            }
            Err(e) => match persisted(e) {
                Fail::Expected(code) => {
                    self.discard(objects, &object_key).await;
                    Err(Fail::Expected(code))
                }
                // The row may refer to the new object: keep it (at worst an orphan).
                fail => Err(fail),
            },
        }
    }

    /// Removes an object nothing refers to; a failure only leaves an orphan.
    async fn discard(&self, objects: &dyn ObjectStore, key: &str) {
        if let Err(e) = objects.delete_object(key, self.clock.now_secs()).await {
            tracing::warn!(error = %e, key, "object not removed");
        }
    }
}
