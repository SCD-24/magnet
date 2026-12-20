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

pub const UPLOADS_PREFIX: &str = "uploads/";
pub const MAX_IMAGE_BASE64_CHARS: usize = 5_242_880;
pub const MAX_IMAGE_BYTES: usize = MAX_IMAGE_BASE64_CHARS / 4 * 3;
pub const ATTACHMENT_REFUSED: &str = "attachment_refused";
pub const IMAGE_TOO_LARGE: &str = "image_too_large";
pub const MAX_PDF_BYTES: usize = 15 * 1024 * 1024;
pub const PDF_TOO_LARGE: &str = "pdf_too_large";
pub const RESERVED_PATH: &str = "reserved_path";
const PAST_UPLOADS: &str = "uploads/\u{10FFFF}";

const PDF_TYPE: &str = "application/pdf";
const PDF_MAGIC: &[u8] = b"%PDF-";
const PLAIN_TEXT_TYPE: &str = "text/plain";

const IMAGE_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

#[must_use]
pub fn is_upload(path: &str) -> bool {
    path.starts_with(UPLOADS_PREFIX)
}

pub fn refuse_upload(path: &str) -> Result<(), SharedError> {
    if is_upload(path) {
        return Err(SharedError::Invalid(RESERVED_PATH));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedRef {
    pub path: String,
    pub version: i32,
    pub sha256: String,
}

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

#[async_trait]
pub trait AttachmentSource: Send + Sync {
    async fn source_attachments(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
    ) -> Result<Vec<PinnedRef>, SharedError>;
}

fn base_type(content_type: &str) -> &str {
    content_type.split(';').next().unwrap_or_default().trim()
}

fn image_type(content_type: &str) -> Option<&'static str> {
    let base = base_type(content_type);
    IMAGE_TYPES
        .into_iter()
        .find(|t| t.eq_ignore_ascii_case(base))
}

fn declared_pdf(content_type: &str) -> bool {
    base_type(content_type).eq_ignore_ascii_case(PDF_TYPE)
}

pub(super) fn pdf_limit(file: &SharedFile) -> Result<usize, Fail> {
    if fits(file, MAX_PDF_BYTES) {
        Ok(MAX_PDF_BYTES)
    } else if declared_pdf(&file.content_type) {
        Err(PDF_TOO_LARGE.into())
    } else {
        Err("not_text".into())
    }
}

pub(super) fn pdf_or_text(
    path: &str,
    file: &SharedFile,
    bytes: Vec<u8>,
    (offset, max_chars): (usize, usize),
) -> Result<Value, Fail> {
    let plain = base_type(&file.content_type).eq_ignore_ascii_case(PLAIN_TEXT_TYPE);
    let may_sniff = !plain && image_type(&file.content_type).is_none();
    let sniffed = may_sniff && bytes.starts_with(PDF_MAGIC);
    if declared_pdf(&file.content_type) || sniffed {
        return Ok(json!({
            "path": path,
            "version": file.version,
            "sha256": file.sha256,
            "media_type": PDF_TYPE,
            "size_bytes": file.size_bytes,
            "pdf_base64": base64::engine::general_purpose::STANDARD.encode(bytes),
        }));
    }
    if !fits(file, MAX_FETCH_BYTES) {
        return Err("not_text".into());
    }
    text_result(path, file, bytes, offset, max_chars)
}

fn refused(task_id: &str, reason: &'static str) -> Fail {
    tracing::warn!(task_id, reason, "attachment read refused");
    ATTACHMENT_REFUSED.into()
}

fn fits(file: &SharedFile, limit: usize) -> bool {
    usize::try_from(file.size_bytes).is_ok_and(|n| n <= limit)
}

impl FileActions {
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
        let limit = pdf_limit(&file)?;
        let bytes = self.pinned_bytes(objects, req, &file, limit).await?;
        let path = shown(&req.agent_id, true, &file.path);
        pdf_or_text(&path, &file, bytes, (offset, max_chars))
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
