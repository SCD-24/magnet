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
mod write_scope;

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
pub use mem::{MemFileEvent, MemFiles, MemObjects, MemRooms};
pub use parse::{action_of, folder_of, Action, Edit, Search};
use parse::{scope_list, scope_read, shown};
pub use store::{FileLimits, FileMove, FileStore, FileWrite, FolderRemoved, Removed, Written};
use write_scope::{has_shared_prefix, SHARED_PREFIX_HINT};

pub const TOOL_PREFIX: &str = "files@1:";
pub const MAX_WRITE_BYTES: usize = 256 * 1024;
pub const MAX_FETCH_BYTES: usize = 1024 * 1024;
pub const MAX_READ_CHARS: usize = 24_000;
pub const LIST_PAGE: usize = 100;
pub const FOLDER_DELETE_CAP: i64 = 500;
pub const EVENT_CREATED: &str = "shared_file.created";
pub const EVENT_UPDATED: &str = "shared_file.updated";
pub const EVENT_FOLDER_DELETED: &str = "shared_file.folder_deleted";
pub use crate::shared::{EVENT_DELETED, EVENT_MOVED};
pub const PATH_OUTSIDE: &str = "path_outside_agent_folder";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OutcomeSummary {
    pub call_shape: CallShape,
    pub status: &'static str,
    pub error_class: Option<String>,
    pub duration_ms: u64,
}

impl OutcomeSummary {
    pub(crate) fn to_json(&self) -> Value {
        json!({
            "call_shape": serde_json::to_value(&self.call_shape).unwrap_or(Value::Null),
            "status": self.status,
            "error_class": self.error_class,
            "duration_ms": self.duration_ms,
        })
    }
}

pub(crate) fn named_shape(tool: &str, name: &str) -> CallShape {
    CallShape {
        program: tool.to_string(),
        subcommand: None,
        names: vec![name.to_string()],
        segments: 1,
    }
}

fn file_summary(action: &Action, done: &Result<Value, Status>, duration_ms: u64) -> OutcomeSummary {
    let name = match action {
        Action::Read { .. } => "read",
        Action::View { .. } => "view",
        Action::List { .. } => "list",
        Action::Write { .. } => "write",
        Action::Delete { .. } => "delete",
        Action::Move { .. } => "move",
        Action::DeleteFolder { .. } => "delete_folder",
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

#[derive(Debug, Clone, PartialEq)]
pub enum FileOutcome {
    Result(Value),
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
                self.write_action(objects, &caller, path, content, *expected_version)
                    .await
            }
            Action::Delete {
                path,
                expected_version,
            } => {
                self.delete_action(objects, &caller, path, *expected_version)
                    .await
            }
            Action::Move {
                from,
                to,
                expected_version,
            } => self.move_action(&caller, from, to, *expected_version).await,
            Action::DeleteFolder { path } => {
                self.delete_folder_action(objects, &caller, path).await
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
        let Some(file) = self.files.get(&caller.user_id, &full).await? else {
            if has_shared_prefix(path) {
                return Ok(json!({ "error": "not_found", "hint": SHARED_PREFIX_HINT }));
            }
            return Err("not_found".into());
        };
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
                fail => Err(fail),
            },
        }
    }

    async fn discard(&self, objects: &dyn ObjectStore, key: &str) {
        if let Err(e) = objects.delete_object(key, self.clock.now_secs()).await {
            tracing::warn!(error = %e, "object not removed");
        }
    }
}
