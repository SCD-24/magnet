use sqlx::Row;

use super::{Store, Tx};

const TRIGGER_SQL: &str = "SELECT e.type AS event_type, e.trust, e.source, \
     e.payload -> 'attachments' AS attachments \
     FROM runtime.task t \
     JOIN event_log.event e ON e.id = t.source_event_id AND e.user_id = t.user_id \
     WHERE t.id = ($1::text)::public.ulid";

const FILE_SQL: &str = "SELECT version, sha256, content_type FROM computer.shared_file \
     WHERE user_id = ($1::text)::public.ulid AND path = $2";

#[derive(Debug, Clone)]
pub struct PastedFileRow {
    pub version: i32,
    pub sha256: String,
    pub content_type: String,
}

#[derive(Debug, Clone)]
pub struct PasteViewRow {
    pub event_type: String,
    pub trust: String,
    pub source: String,
    pub attachments: serde_json::Value,
    pub file: Option<PastedFileRow>,
}

impl Store {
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
