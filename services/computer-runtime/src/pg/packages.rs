//! `PackageStore` over `computer.approved_package`, `computer.package_offer` and
//! `computer.user_package_settings`.

use async_trait::async_trait;
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::Row;

use crate::packages::{
    abandoned, ApprovedPackage, DebEntry, LocalDeb, Offer, OfferResult, OfferStatus, PackageSource,
    PackageStore,
};
use crate::store::StoreError;

use super::{backend, PgStore, Tx, EVENT_SOURCE};

const OFFER_COLUMNS: &str = "id::text AS id, user_id::text AS user_id, vm_id::text AS vm_id, \
     packages, status, EXTRACT(EPOCH FROM created_at)::bigint AS created_at, \
     EXTRACT(EPOCH FROM answered_at)::bigint AS answered_at, result";

fn offer_of(r: &PgRow) -> Result<Offer, sqlx::Error> {
    let status: String = r.try_get("status")?;
    let result: Option<Value> = r.try_get("result")?;
    Ok(Offer {
        id: r.try_get("id")?,
        user_id: r.try_get("user_id")?,
        vm_id: r.try_get("vm_id")?,
        packages: r.try_get("packages")?,
        status: OfferStatus::parse(&status)
            .ok_or_else(|| sqlx::Error::Decode(format!("unknown offer status {status}").into()))?,
        created_at: r.try_get("created_at")?,
        answered_at: r.try_get("answered_at")?,
        result: result.as_ref().and_then(OfferResult::from_json),
    })
}

/// The newest offer of `vm_id`, locked for the rest of `tx`. One still installing past its
/// bound ([`abandoned`]) is first finished as interrupted, so it no longer blocks the VM.
async fn settle_latest(
    tx: &mut Tx,
    user_id: &str,
    vm_id: &str,
) -> Result<Option<Offer>, sqlx::Error> {
    let sql = format!(
        "SELECT {OFFER_COLUMNS}, EXTRACT(EPOCH FROM now())::bigint AS db_now \
         FROM computer.package_offer WHERE user_id = $1::text AND vm_id = $2::text \
         ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE"
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(user_id)
        .bind(vm_id)
        .fetch_optional(&mut **tx)
        .await?;
    let Some(row) = row else { return Ok(None) };
    let offer = offer_of(&row)?;
    match abandoned(&offer, row.try_get("db_now")?) {
        Some(result) => finish_abandoned(tx, &offer, &result).await.map(Some),
        None => Ok(Some(offer)),
    }
}

/// Finishes the abandoned `offer` with `result`, locked in `tx`; the finished offer.
async fn finish_abandoned(
    tx: &mut Tx,
    offer: &Offer,
    result: &OfferResult,
) -> Result<Offer, sqlx::Error> {
    tracing::warn!(offer_id = %offer.id, vm_id = %offer.vm_id, "abandoned package reinstall finished");
    let sql = format!(
        "UPDATE computer.package_offer SET status = 'done', result = $2 \
         WHERE id = $1::text RETURNING {OFFER_COLUMNS}"
    );
    let done = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(&offer.id)
        .bind(result.to_json())
        .fetch_one(&mut **tx)
        .await?;
    offer_of(&done)
}

fn approved_of(r: &PgRow) -> Result<ApprovedPackage, sqlx::Error> {
    let stored: String = r.try_get("source")?;
    let source = PackageSource::parse(&stored)
        .ok_or_else(|| sqlx::Error::Decode(format!("unknown package source {stored}").into()))?;
    Ok(ApprovedPackage {
        package: r.try_get("package")?,
        approved_by_agent: r.try_get("approved_by_agent")?,
        approved_at: r.try_get("approved_at")?,
        source,
        deb: local_deb_of(r)?,
    })
}

/// The row's local deb; `None` on an apt row (the table's CHECK keeps the three together).
fn local_deb_of(r: &PgRow) -> Result<Option<LocalDeb>, sqlx::Error> {
    let path: Option<String> = r.try_get("deb_path")?;
    let Some(path) = path else { return Ok(None) };
    Ok(Some(LocalDeb {
        path,
        sha256: r.try_get("deb_sha256")?,
        version: r.try_get("deb_version")?,
    }))
}

#[async_trait]
impl PackageStore for PgStore {
    async fn approve(
        &self,
        user_id: &str,
        agent_id: &str,
        packages: &[String],
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(
            "INSERT INTO computer.approved_package (user_id, package, approved_by_agent) \
             SELECT $1::text, p, $2::text FROM unnest($3::text[]) AS p \
             ON CONFLICT (user_id, package) DO NOTHING",
        )
        .bind(user_id)
        .bind(agent_id)
        .bind(packages)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn approve_deb(
        &self,
        user_id: &str,
        agent_id: &str,
        entry: &DebEntry,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(
            "INSERT INTO computer.approved_package (user_id, package, approved_by_agent, source, \
             deb_path, deb_sha256, deb_version) VALUES ($1::text, $2, $3::text, 'deb', $4, $5, $6) \
             ON CONFLICT (user_id, package) DO UPDATE SET source = 'deb', \
             deb_path = EXCLUDED.deb_path, deb_sha256 = EXCLUDED.deb_sha256, \
             deb_version = EXCLUDED.deb_version, \
             approved_by_agent = EXCLUDED.approved_by_agent, approved_at = now()",
        )
        .bind(user_id)
        .bind(&entry.package)
        .bind(agent_id)
        .bind(&entry.path)
        .bind(&entry.sha256)
        .bind(&entry.version)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn approved(&self, user_id: &str) -> Result<Vec<ApprovedPackage>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let rows = sqlx::query(
            "SELECT package, approved_by_agent::text AS approved_by_agent, \
             EXTRACT(EPOCH FROM approved_at)::bigint AS approved_at, \
             source, deb_path, deb_sha256, deb_version \
             FROM computer.approved_package WHERE user_id = $1::text \
             ORDER BY approved_at, package",
        )
        .bind(user_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        rows.iter()
            .map(approved_of)
            .collect::<Result<_, _>>()
            .map_err(|e| backend(&e))
    }

    async fn forget(&self, user_id: &str, package: &str) -> Result<bool, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let done = sqlx::query(
            "DELETE FROM computer.approved_package WHERE user_id = $1::text AND package = $2",
        )
        .bind(user_id)
        .bind(package)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(done.rows_affected() > 0)
    }

    async fn open_offer(
        &self,
        user_id: &str,
        vm_id: &str,
        packages: &[String],
    ) -> Result<Option<Offer>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        settle_latest(&mut tx, user_id, vm_id)
            .await
            .map_err(|e| backend(&e))?;
        let sql = format!(
            "INSERT INTO computer.package_offer (id, user_id, vm_id, packages, status) \
             VALUES ($1::text, $2::text, $3::text, $4, 'pending') \
             ON CONFLICT (vm_id) WHERE status IN ('pending', 'installing') DO NOTHING \
             RETURNING {OFFER_COLUMNS}"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(ulid::Ulid::generate().to_string())
            .bind(user_id)
            .bind(vm_id)
            .bind(packages)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        row.as_ref()
            .map(offer_of)
            .transpose()
            .map_err(|e| backend(&e))
    }

    async fn offer_for_vm(&self, user_id: &str, vm_id: &str) -> Result<Option<Offer>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let offer = settle_latest(&mut tx, user_id, vm_id)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(offer)
    }

    async fn start_offer(
        &self,
        user_id: &str,
        offer_id: &str,
    ) -> Result<Option<Offer>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "UPDATE computer.package_offer SET status = 'installing', answered_at = now() \
             WHERE user_id = $1::text AND id = $2::text AND status = 'pending' \
             RETURNING {OFFER_COLUMNS}"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(user_id)
            .bind(offer_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        row.as_ref()
            .map(offer_of)
            .transpose()
            .map_err(|e| backend(&e))
    }

    async fn finish_offer(
        &self,
        user_id: &str,
        offer_id: &str,
        result: &OfferResult,
    ) -> Result<bool, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let done = sqlx::query(
            "UPDATE computer.package_offer SET status = 'done', result = $3 \
             WHERE user_id = $1::text AND id = $2::text AND status = 'installing'",
        )
        .bind(user_id)
        .bind(offer_id)
        .bind(result.to_json())
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(done.rows_affected() > 0)
    }

    async fn auto_reinstall(&self, user_id: &str) -> Result<bool, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let on: Option<bool> = sqlx::query_scalar(
            "SELECT auto_reinstall FROM computer.user_package_settings WHERE user_id = $1::text",
        )
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        Ok(on.unwrap_or(true))
    }

    async fn set_auto_reinstall(&self, user_id: &str, on: bool) -> Result<(), StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(
            "INSERT INTO computer.user_package_settings (user_id, auto_reinstall) \
             VALUES ($1::text, $2) ON CONFLICT (user_id) \
             DO UPDATE SET auto_reinstall = EXCLUDED.auto_reinstall, updated_at = now()",
        )
        .bind(user_id)
        .bind(on)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn append_event(
        &self,
        user_id: &str,
        vm_id: &str,
        event_type: &str,
        payload: &Value,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let mut body = payload.clone();
        if let Some(fields) = body.as_object_mut() {
            fields.insert("vm_id".to_owned(), Value::from(vm_id));
        }
        sqlx::query(
            "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
             user_id, source, trust) VALUES ($1::text, NULL, NULL, $2, $3, now(), $4::text, $5, \
             'system')",
        )
        .bind(ulid::Ulid::generate().to_string())
        .bind(event_type)
        .bind(body)
        .bind(user_id)
        .bind(EVENT_SOURCE)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }
}
