//! Chat attachments: the reserved `uploads/` prefix of the shared folder and the `view` read.
//!
//! A message carries pinned references (`path`, `version`, `sha256`) to files the user uploaded.
//! `view` is the only way an agent reads such a file: the reference must be on a human message this
//! agent was woken by, in the thread of the human message that started the task's chain, and the
//! stored row and the bytes must still match the pin. Every other outcome is the one plain [`ATTACHMENT_REFUSED`], so a refusal says nothing about whether
//! the file exists. Agents never change `uploads/`: the file tools are confined to the agent's
//! folder, and the VM RPCs refuse the prefix and never feed it to a VM (`pg/shared.rs`, with
//! row-level security behind them in `db/migrations/0090_chat_attachments_read.sql`).

use async_trait::async_trait;
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::fail::{backend, Fail};
use super::parse::shown;
use super::text::text_result;
use super::{FileActions, MAX_FETCH_BYTES};
use crate::execute::ActionRequest;
use crate::shared::{ObjectStore, SharedError, SharedFile};

/// Reserved prefix of the shared folder that holds uploaded chat attachments.
pub const UPLOADS_PREFIX: &str = "uploads/";
/// Largest base64 image a model takes (the Model Gateway's `MAX_IMAGE_BASE64_CHARS`).
pub const MAX_IMAGE_BASE64_CHARS: usize = 5_242_880;
/// Largest image a view returns: exactly what encodes to [`MAX_IMAGE_BASE64_CHARS`].
pub const MAX_IMAGE_BYTES: usize = MAX_IMAGE_BASE64_CHARS / 4 * 3;
/// Error code: the reference is not readable by this task, or no longer matches.
pub const ATTACHMENT_REFUSED: &str = "attachment_refused";
/// Error code: the attachment is an image above [`MAX_IMAGE_BYTES`].
pub const IMAGE_TOO_LARGE: &str = "image_too_large";
/// Error code of a VM RPC that addresses [`UPLOADS_PREFIX`].
pub const RESERVED_PATH: &str = "reserved_path";
/// Sorts after every sane path under [`UPLOADS_PREFIX`], in byte order.
const PAST_UPLOADS: &str = "uploads/\u{10FFFF}";

/// Image types a model can take.
const IMAGE_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/// Whether the stored `path` lies under the reserved [`UPLOADS_PREFIX`].
#[must_use]
pub fn is_upload(path: &str) -> bool {
    path.starts_with(UPLOADS_PREFIX)
}

/// Refuses a VM RPC that addresses the stored `path` under the reserved prefix.
pub fn refuse_upload(path: &str) -> Result<(), SharedError> {
    if is_upload(path) {
        return Err(SharedError::Invalid(RESERVED_PATH));
    }
    Ok(())
}

/// A pinned reference to an uploaded file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedRef {
    /// Stored path, under [`UPLOADS_PREFIX`].
    pub path: String,
    /// The file's version when it was attached.
    pub version: i32,
    /// Lowercase hex SHA-256 of its content when it was attached.
    pub sha256: String,
}

/// The pinned references in a message's `attachments` value; a malformed entry matches nothing
/// and is left out.
#[must_use]
pub fn pinned_refs(attachments: &Value) -> Vec<PinnedRef> {
    let entry = |v: &Value| {
        Some(PinnedRef {
            path: v.get("path")?.as_str()?.to_string(),
            version: i32::try_from(v.get("version")?.as_i64()?).ok()?,
            sha256: v.get("sha256")?.as_str()?.to_string(),
        })
    };
    attachments
        .as_array()
        .map_or_else(Vec::new, |a| a.iter().filter_map(entry).collect())
}

/// Where a task's readable references come from.
#[async_trait]
pub trait AttachmentSource: Send + Sync {
    /// The references on the human messages that woke `agent_id` in the thread of the human
    /// message that started `task_id`'s chain, under `user_id`'s row-level security. Empty when the
    /// task is another agent's or another user's, or when no human message started its chain.
    async fn source_attachments(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
    ) -> Result<Vec<PinnedRef>, SharedError>;
}

/// The media type a model can take for `content_type`, without parameters.
fn image_type(content_type: &str) -> Option<&'static str> {
    let base = content_type.split(';').next().unwrap_or_default().trim();
    IMAGE_TYPES
        .into_iter()
        .find(|t| t.eq_ignore_ascii_case(base))
}

fn refused(task_id: &str, reason: &'static str) -> Fail {
    tracing::warn!(task_id, reason, "attachment read refused");
    ATTACHMENT_REFUSED.into()
}

fn fits(file: &SharedFile, limit: usize) -> bool {
    usize::try_from(file.size_bytes).is_ok_and(|n| n <= limit)
}

impl FileActions {
    /// Reads the file `pin` names for the request's task: an image as base64, anything else under
    /// the limits of a text read.
    pub(super) async fn view(
        &self,
        objects: &dyn ObjectStore,
        req: &ActionRequest,
        pin: &PinnedRef,
        (offset, max_chars): (usize, usize),
    ) -> Result<Value, Fail> {
        let file = self.pinned_file(req, pin).await?;
        if let Some(media_type) = image_type(&file.content_type) {
            return self.view_image(objects, req, &file, media_type).await;
        }
        if !fits(&file, MAX_FETCH_BYTES) {
            return Err("not_text".into());
        }
        let bytes = self
            .pinned_bytes(objects, req, &file, MAX_FETCH_BYTES)
            .await?;
        let path = shown(&req.agent_id, true, &file.path);
        text_result(&path, &file, bytes, offset, max_chars)
    }

    async fn view_image(
        &self,
        objects: &dyn ObjectStore,
        req: &ActionRequest,
        file: &SharedFile,
        media_type: &str,
    ) -> Result<Value, Fail> {
        if !fits(file, MAX_IMAGE_BYTES) {
            return Err(IMAGE_TOO_LARGE.into());
        }
        let bytes = self
            .pinned_bytes(objects, req, file, MAX_IMAGE_BYTES)
            .await?;
        Ok(json!({
            "path": shown(&req.agent_id, true, &file.path),
            "version": file.version,
            "sha256": file.sha256,
            "media_type": media_type,
            "size_bytes": file.size_bytes,
            "data_base64": base64::engine::general_purpose::STANDARD.encode(bytes),
        }))
    }

    /// The stored file `pin` names, when the task may read it and it still matches.
    async fn pinned_file(&self, req: &ActionRequest, pin: &PinnedRef) -> Result<SharedFile, Fail> {
        if !is_upload(&pin.path) {
            return Err(refused(&req.task_id, "not_an_upload"));
        }
        let allowed = self
            .files
            .source_attachments(&req.user_id, &req.agent_id, &req.task_id)
            .await?;
        if !allowed.contains(pin) {
            return Err(refused(&req.task_id, "not_on_message"));
        }
        let Some(file) = self.files.get(&req.user_id, &pin.path).await? else {
            return Err(refused(&req.task_id, "gone"));
        };
        if file.version != pin.version || file.sha256 != pin.sha256 {
            return Err(refused(&req.task_id, "stale"));
        }
        Ok(file)
    }

    /// The object of `file`, whose row already matched the pin, when its bytes hash to the pin.
    async fn pinned_bytes(
        &self,
        objects: &dyn ObjectStore,
        req: &ActionRequest,
        file: &SharedFile,
        limit: usize,
    ) -> Result<Vec<u8>, Fail> {
        let bytes = objects
            .get_object(&file.object_key, limit, self.clock.now_secs())
            .await
            .map_err(backend)?
            .ok_or(Fail::Consumed(SharedError::ObjectMissing))?;
        if hex::encode(Sha256::digest(&bytes)) != file.sha256 {
            return Err(refused(&req.task_id, "bytes_differ"));
        }
        Ok(bytes)
    }

    /// Like [`super::FileStore::list`] but without uploads, which only `view` reads. Uploads sort
    /// together, so only the rows before them are kept and one more read past them fills the page.
    pub(super) async fn listed_files(
        &self,
        user_id: &str,
        prefix: &str,
        after: Option<&str>,
        limit: i64,
    ) -> Result<Vec<SharedFile>, SharedError> {
        let mut rows = self.files.list(user_id, prefix, after, limit).await?;
        if !rows.iter().any(|f| is_upload(&f.path)) {
            return Ok(rows);
        }
        rows.retain(|f| f.path.as_str() < UPLOADS_PREFIX);
        let left = limit - i64::try_from(rows.len()).unwrap_or(limit);
        let rest = self
            .files
            .list(user_id, prefix, Some(PAST_UPLOADS), left)
            .await?;
        rows.extend(rest.into_iter().filter(|f| !is_upload(&f.path)));
        Ok(rows)
    }
}
