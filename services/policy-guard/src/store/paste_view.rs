//! The stored facts that decide whether a `files@1:view` reads the user's own pasted text: the
//! event that started the task and the stored row of the pinned file. Read-only, in a transaction
//! of its own, so a failed read can never abort the transaction that records the decision.

use sqlx::Row;

use super::{Store, Tx};

/// The event the task was started by (`runtime.task.source_event_id`), for the task's own user.
const TRIGGER_SQL: &str = "SELECT e.type AS event_type, e.trust, e.source, \
     e.payload -> 'attachments' AS attachments \
     FROM runtime.task t \
     JOIN event_log.event e ON e.id = t.source_event_id AND e.user_id = t.user_id \
     WHERE t.id = ($1::text)::public.ulid";

/// The stored row of the shared file at `$2` of user `$1`.
const FILE_SQL: &str = "SELECT version, sha256, content_type FROM computer.shared_file \
     WHERE user_id = ($1::text)::public.ulid AND path = $2";

/// The stored row of the file a view pins.
#[derive(Debug, Clone)]
pub struct PastedFileRow {
    /// The row's current version.
    pub version: i32,
    /// Lowercase hex SHA-256 of the row's current content.
    pub sha256: String,
    /// The declared content type, as stored.
    pub content_type: String,
}

/// The event that started a task, and the stored row of the path a view pins.
#[derive(Debug, Clone)]
pub struct PasteViewRow {
    /// The event's type.
    pub event_type: String,
    /// The event's trust.
    pub trust: String,
    /// The event's source service.
    pub source: String,
    /// The event payload's `attachments` value (`Null` when absent).
    pub attachments: serde_json::Value,
    /// The stored row of the pinned path; `None` when there is none.
    pub file: Option<PastedFileRow>,
}

impl Store {
    /// The starting event of `task_id` and the stored row of `path`, read for `user_id` only;
    /// `None` when the task has no starting event visible to that user.
    pub async fn paste_view_facts(
        &self,
        user_id: &str,
        task_id: &str,
        path: &str,
    ) -> Result<Option<PasteViewRow>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let found = trigger_in(&mut tx, task_id).await?;
        let row = match found {
            Some(mut row) => {
                row.file = file_in(&mut tx, user_id, path).await?;
                Some(row)
            }
            None => None,
        };
        tx.rollback().await?;
        Ok(row)
    }
}

/// The starting event of `task_id` inside `tx`, with no file yet.
async fn trigger_in(tx: &mut Tx, task_id: &str) -> Result<Option<PasteViewRow>, sqlx::Error> {
    let row = sqlx::query(TRIGGER_SQL)
        .bind(task_id)
        .fetch_optional(&mut **tx)
        .await?;
    row.map(|r| {
        Ok(PasteViewRow {
            event_type: r.try_get("event_type")?,
            trust: r.try_get("trust")?,
            source: r.try_get("source")?,
            attachments: r
                .try_get::<Option<serde_json::Value>, _>("attachments")?
                .unwrap_or_default(),
            file: None,
        })
    })
    .transpose()
}

/// The stored row of `path` of `user_id` inside `tx`.
async fn file_in(
    tx: &mut Tx,
    user_id: &str,
    path: &str,
) -> Result<Option<PastedFileRow>, sqlx::Error> {
    let row = sqlx::query(FILE_SQL)
        .bind(user_id)
        .bind(path)
        .fetch_optional(&mut **tx)
        .await?;
    row.map(|r| {
        Ok(PastedFileRow {
            version: r.try_get("version")?,
            sha256: r.try_get("sha256")?,
            content_type: r.try_get("content_type")?,
        })
    })
    .transpose()
}
