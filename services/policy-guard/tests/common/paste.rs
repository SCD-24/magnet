use guard_proto::guard::v1::ActionRequest;
use serde_json::{json, Value};

use super::{new_id, Seed, MESSAGE_TEXT_SHA256};

pub const VERSION: i32 = 1;
pub const SHA256: &str = MESSAGE_TEXT_SHA256;
pub const TEXT_PLAIN: &str = "text/plain";
const SIZE: i32 = 5;
const WEB_SOURCE: &str = "web-app";
const USER_TRUST: &str = "user";

#[must_use]
pub fn upload_path(seed: &Seed) -> String {
    format!("uploads/{}/{}.txt", seed.user, new_id())
}

#[must_use]
pub fn attachment(path: &str, paste: bool) -> Value {
    let mut r = json!({"path": path, "version": VERSION, "sha256": SHA256, "name": "Pasted text",
                       "mediaType": TEXT_PLAIN, "size": SIZE});
    if paste {
        r["source"] = json!("paste");
    }
    r
}

pub async fn message(seed: &Seed, attachments: &[Value]) -> String {
    let id = new_id();
    let payload = json!({"threadId": new_id(), "text": "", "mentions": [],
                         "attachments": attachments});
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, NULL, NULL, 'message.received', $2, now(), \
         $3::text, $4, $5)",
    )
    .bind(&id)
    .bind(payload)
    .bind(&seed.user)
    .bind(WEB_SOURCE)
    .bind(USER_TRUST)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

pub async fn start_task_from(seed: &Seed, event_id: &str) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "UPDATE runtime.task SET requested_by = 'user', source_event_id = $1::text \
         WHERE id = $2::text",
    )
    .bind(event_id)
    .bind(&seed.task)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

pub async fn store_upload(seed: &Seed, path: &str, content_type: &str) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, \
         content_type, sha256, version, updated_by) \
         VALUES ($1::text, $2::text, $3, $4, $5, $6, $7, $8, 'user')",
    )
    .bind(new_id())
    .bind(&seed.user)
    .bind(path)
    .bind(format!("{}/{}", seed.user, new_id()))
    .bind(SIZE)
    .bind(content_type)
    .bind(SHA256)
    .bind(VERSION)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

pub async fn remove_uploads(seed: &Seed) {
    seed.exec(
        "DELETE FROM computer.shared_file WHERE user_id = $1::text",
        &seed.user,
    )
    .await;
}

#[must_use]
pub fn view_of(seed: &Seed, path: &str) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = "files@1:view".into();
    req.destination = "internal:files".into();
    req.arguments = json!({"path": path, "version": VERSION, "sha256": SHA256})
        .to_string()
        .into_bytes();
    req.credential_handle = String::new();
    req
}

pub async fn floor(seed: &Seed) -> Vec<String> {
    let mut tx = seed.tx().await;
    let (labels,): (Vec<String>,) =
        sqlx::query_as("SELECT inherited_taint FROM runtime.task WHERE id = $1::text")
            .bind(&seed.task)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    labels
}
