//! `ExecuteFileAction`: the `files@1` tool (read, list, write, delete) on the agent's own folder
//! `agents/<agent_id>/` of the user's shared folder. `read` and `list` also accept a path with a
//! single leading `/`, relative to the user's whole shared root (other agents' folders included;
//! results then show `/`-prefixed paths, but only while the agent's live computer settings give
//! it shared files: an isolated agent with `shared_enabled` off gets `path_outside_agent_folder`);
//! `write`, `edit` and `delete` accept it too (same gate). `view` reads a chat attachment by pinned
//! reference (see [`attachment`]); `read` and `list` never show the `uploads/` it lives in.
//! The runtime re-checks the Policy Guard's
//! decision exactly as for computer actions (same refusal reasons, claim and audit events, and
//! the same refusal while the user holds the input lock) but needs no VM. Expected failures
//! (`not_found`, `version_conflict`, `quota_exceeded`, `too_large`, `not_text`,
//! `path_outside_agent_folder`, `attachment_refused`, `image_too_large`, `pdf_too_large`,
//! `invalid_pattern`, `edit_not_found`, `edit_ambiguous`) are returned as `{"error": code}` results so the model can act
//! on them.

// `tonic::Status` is the error type of every gRPC-facing call.
#![allow(clippy::result_large_err)]

mod access;
mod attachment;
mod edit;
mod fail;
mod mem;
mod parse;
mod search;
mod store;
#[cfg(test)]
mod tests;
mod text;

use std::sync::Arc;

use call_shape::CallShape;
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
    IMAGE_TOO_LARGE, MAX_IMAGE_BASE64_CHARS, MAX_IMAGE_BYTES, MAX_PDF_BYTES, PDF_TOO_LARGE,
    RESERVED_PATH, UPLOADS_PREFIX,
};
use attachment::{pdf_limit, pdf_or_text};
use fail::{backend, persisted, Fail};
pub use mem::{MemFileEvent, MemFiles, MemObjects};
pub use parse::{action_of, folder_of, Action, Edit, Search};
use parse::{scope_list, scope_read, scope_write, shown};
pub use store::{FileLimits, FileStore, FileWrite, Removed, Written};

/// Prefix of the tool references this module executes.
pub const TOOL_PREFIX: &str = "files@1:";
/// Largest `content` of a write (256 KiB).
pub const MAX_WRITE_BYTES: usize = 256 * 1024;
/// Largest object a read fetches (1 MiB).
pub const MAX_FETCH_BYTES: usize = 1024 * 1024;
/// Most characters one read returns; a page is shorter when escaping would not fit the model.
pub const MAX_READ_CHARS: usize = 24_000;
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

/// Value-free summary of how one executed action ended: the call's shape (names only), whether
/// it succeeded, a coarse error class, and how long it took. Never holds a command, path,
/// argument or reply value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OutcomeSummary {
    /// Program or tool and the names (flags, kinds, actions) it was called with.
    pub call_shape: CallShape,
    /// `ok` or `error`.
    pub status: &'static str,
    /// Coarse class of a failure (`exit:N`, `timed_out`, `rpc:<code>`, a files error code).
    pub error_class: Option<String>,
    /// Wall-clock milliseconds the execution took.
    pub duration_ms: u64,
}

impl OutcomeSummary {
    /// The summary as JSON; infallible.
    pub(crate) fn to_json(&self) -> Value {
        json!({
            "call_shape": serde_json::to_value(&self.call_shape).unwrap_or(Value::Null),
            "status": self.status,
            "error_class": self.error_class,
            "duration_ms": self.duration_ms,
        })
    }
}

/// Shape of a call made by tool `tool` with the single name `name`.
pub(crate) fn named_shape(tool: &str, name: &str) -> CallShape {
    CallShape {
        program: tool.to_string(),
        subcommand: None,
        names: vec![name.to_string()],
        segments: 1,
    }
}

/// The summary of a finished `files@1` action: `{tool: "files", names: [action]}`; a result
/// carrying `{"error": code}` or a failed call is an error.
fn file_summary(action: &Action, done: &Result<Value, Status>, duration_ms: u64) -> OutcomeSummary {
    let name = match action {
        Action::Read { .. } => "read",
        Action::View { .. } => "view",
        Action::List { .. } => "list",
        Action::Write { .. } => "write",
        Action::Delete { .. } => "delete",
        Action::Edit(_) => "edit",
        Action::Grep(_) => "grep",
        Action::Glob(_) => "glob",
    };
    let error_class = match done {
        Ok(v) => v
            .get("error")
            .map(|e| e.as_str().unwrap_or("error").to_string()),
        Err(status) => Some(format!("rpc:{:?}", status.code())),
    };
    OutcomeSummary {
        call_shape: named_shape("files", name),
        status: if error_class.is_some() { "error" } else { "ok" },
        error_class,
        duration_ms,
    }
}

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
        let started = std::time::Instant::now();
        let result = match self.perform(objects.as_ref(), req, action).await {
            Ok(v) => v,
            Err(Fail::Expected(code)) => json!({ "error": code }),
            Err(Fail::Backend(e)) => {
                release_claim(self.actions.as_ref(), req, &claim_id, self.clock.now_secs()).await;
                return Err(e.into());
            }
            Err(Fail::Consumed(e)) => {
                // A missing audit is logged by `finish_durably`; the call answers the failure.
                let status = Status::from(e);
                let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                let summary = file_summary(action, &Err(status.clone()), duration_ms);
                let _ = finish_durably(
                    self.actions.as_ref(),
                    req,
                    &claim_id,
                    false,
                    None,
                    &summary.to_json(),
                    self.clock.now_secs(),
                )
                .await;
                return Err(status);
            }
        };
        let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let summary = file_summary(action, &Ok(result.clone()), duration_ms).to_json();
        finish_durably(
            self.actions.as_ref(),
            req,
            &claim_id,
            true,
            None,
            &summary,
            self.clock.now_secs(),
        )
        .await?;
        tracing::debug!(%summary, "file action summarized");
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
            Action::Grep(search) => self.grep(objects, &caller, search).await,
            Action::Glob(search) => self.glob(&caller, search).await,
            Action::Edit(edit) => self.edit(objects, &caller, edit).await,
            Action::Write {
                path,
                content,
                expected_version,
            } => {
                let (full, shared) = scope_write(agent, path)?;
                self.guard_root(&caller, shared).await?;
                self.write(
                    objects,
                    &caller,
                    (&full, shared),
                    content,
                    *expected_version,
                )
                .await
            }
            Action::Delete {
                path,
                expected_version,
            } => {
                let (full, shared) = scope_write(agent, path)?;
                self.guard_root(&caller, shared).await?;
                let removed = self
                    .files
                    .remove(&caller, &full, *expected_version)
                    .await
                    .map_err(persisted)?;
                if let Some(key) = &removed.discard {
                    self.discard(objects, key).await;
                }
                Ok(json!({ "path": shown(agent, shared, &removed.file.path), "deleted": true }))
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
        let limit = pdf_limit(&file)?;
        let bytes = objects
            .get_object(&file.object_key, limit, self.clock.now_secs())
            .await
            .map_err(backend)?
            .ok_or(Fail::Consumed(SharedError::ObjectMissing))?;
        let path = shown(&caller.agent_id, shared, &file.path);
        pdf_or_text(&path, &file, bytes, (offset, max_chars))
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
        (full, shared): (&str, bool),
        content: &str,
        expected_version: Option<i32>,
    ) -> Result<Value, Fail> {
        if content.len() > MAX_WRITE_BYTES {
            return Err("too_large".into());
        }
        let size_bytes = i64::try_from(content.len()).unwrap_or(i64::MAX);
        let content_type = content_type_for(full);
        let object_key = format!("shared/{}/{}", caller.user_id, ulid::Ulid::generate());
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
            folder: if shared {
                String::new()
            } else {
                folder_of(&caller.agent_id)
            },
            object_key: object_key.clone(),
            sha256: hex::encode(Sha256::digest(content.as_bytes())),
            size_bytes,
            content_type: content_type.to_string(),
            expected_version,
            // A root write is bounded by the user quota only: its empty folder spans every file.
            folder_quota: if shared {
                self.limits.user_quota
            } else {
                self.limits.agent_quota
            },
            user_quota: self.limits.user_quota,
        };
        match self.files.write(caller, &write).await {
            Ok(done) => {
                if let Some(old) = &done.discard {
                    self.discard(objects, old).await;
                }
                Ok(json!({
                    "path": shown(&caller.agent_id, shared, &done.file.path),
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

    /// Removes an object nothing refers to; a failure only leaves an orphan. The log line carries
    /// the store's error text and never the key: it holds the user's id, and the error text is
    /// kept free of the URL by the store.
    async fn discard(&self, objects: &dyn ObjectStore, key: &str) {
        if let Err(e) = objects.delete_object(key, self.clock.now_secs()).await {
            tracing::warn!(error = %e, "object not removed");
        }
    }
}
