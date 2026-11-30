//! `WakeStore` over `computer.agent_wake` (migrations 0154, 0156). Every statement runs under the row's
//! user's `app.user_id`; only [`WakeStore::list_pending`] reads across tenants, through the
//! SECURITY DEFINER `computer.list_pending_wakes`. A Stop is read through
//! `computer.task_is_cancelled` (migration 0155).

use async_trait::async_trait;
use sqlx::Row;

use crate::config::WakeLimits;
use crate::store::{StoreError, VmRow};
use crate::wake::{
    FiredReason, FiredWake, PendingWake, Registered, WakeKind, WakeRow, WakeStore, WAKE_FIRED_EVENT,
};

use super::{backend, PgStore, Tx, EVENT_SOURCE};

const ROW_COLUMNS: &str = "id::text AS id, vm_id::text AS vm_id, agent_id::text AS agent_id, \
     user_id::text AS user_id, task_id::text AS task_id, kind, program_name, note, deadline_at, \
     created_at, restarted_at";
/// Serializes registrations of one user, so the cap counts and the insert are one decision.
const REGISTER_LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('computer.agent_wake:' || $1, 0))";
/// `(pending of the agent, pending of the user, registered by the agent since $3, raw pending of
/// the agent, raw pending of the user)`; the wakes whose ids are in `$4` (a program that exited)
/// are not pending for the first two, but the raw counts hold every pending wake.
const COUNTS: &str = "SELECT \
     count(*) FILTER (WHERE agent_id = $2::text AND fired_at = 0 AND id::text <> ALL($4::text[])), \
     count(*) FILTER (WHERE fired_at = 0 AND id::text <> ALL($4::text[])), \
     count(*) FILTER (WHERE agent_id = $2::text AND created_at > $3::text::bigint), \
     count(*) FILTER (WHERE agent_id = $2::text AND fired_at = 0), \
     count(*) FILTER (WHERE fired_at = 0) \
     FROM computer.agent_wake WHERE user_id = $1::text";
const INSERT: &str = "INSERT INTO computer.agent_wake (id, vm_id, agent_id, user_id, task_id, \
     kind, program_name, note, deadline_at, created_at) VALUES ($1::text, $2::text, $3::text, \
     $4::text, $5::text, $6, $7, $8, $9::text::bigint, $10::text::bigint)";
const CANCEL_ONE: &str = "UPDATE computer.agent_wake SET fired_at = $3::text::bigint, \
     fired_reason = 'cancelled' WHERE id = $1::text AND fired_at = 0 \
     AND ($2::text IS NULL OR agent_id = $2::text)";
const CANCEL_AGENT: &str = "UPDATE computer.agent_wake SET fired_at = $3::text::bigint, \
     fired_reason = 'cancelled' WHERE vm_id = $1::text AND agent_id = $2::text AND fired_at = 0";
/// Marks the pending, unmarked program wakes of VM `$1` at `$3`, in one statement with the check
/// that the VM is still at version `$2`, as `clear_vm`: a read of the version first could pass
/// just before a takeover.
const MARK_RESTARTED: &str = "UPDATE computer.agent_wake SET restarted_at = $3::text::bigint \
     WHERE vm_id = $1::text AND kind = 'program' AND fired_at = 0 AND restarted_at = 0 \
     AND EXISTS (SELECT 1 FROM computer.vm WHERE id = $1::text AND version = $2::text::int)";
const CANCEL_STOPPED: &str = "UPDATE computer.agent_wake SET fired_at = $1::text::bigint, \
     fired_reason = 'cancelled' WHERE fired_at = 0 AND computer.task_is_cancelled(task_id::text)";

/// The `kind` column of `row`.
fn kind_of(row: &sqlx::postgres::PgRow) -> Result<WakeKind, sqlx::Error> {
    let kind: String = row.try_get("kind")?;
    WakeKind::parse(&kind).ok_or_else(|| sqlx::Error::ColumnDecode {
        index: "kind".into(),
        source: format!("unknown wake kind {kind:?}").into(),
    })
}

fn row_of(row: &sqlx::postgres::PgRow) -> Result<WakeRow, sqlx::Error> {
    let kind = kind_of(row)?;
    Ok(WakeRow {
        id: row.try_get("id")?,
        vm_id: row.try_get("vm_id")?,
        agent_id: row.try_get("agent_id")?,
        user_id: row.try_get("user_id")?,
        task_id: row.try_get("task_id")?,
        kind,
        program_name: row.try_get("program_name")?,
        note: row.try_get("note")?,
        deadline_at: row.try_get("deadline_at")?,
        created_at: row.try_get("created_at")?,
        restarted_at: row.try_get("restarted_at")?,
    })
}

fn rows_of(rows: &[sqlx::postgres::PgRow]) -> Result<Vec<WakeRow>, StoreError> {
    rows.iter()
        .map(row_of)
        .collect::<Result<_, _>>()
        .map_err(|e| backend(&e))
}

/// The counts of [`COUNTS`].
type Counts = (i64, i64, i64, i64, i64);

/// Which cap of `limits`, if any, the counts hit.
fn verdict((agent, user, recent, raw_agent, raw_user): Counts, limits: &WakeLimits) -> Registered {
    if agent >= limits.agent_pending || raw_agent >= limits.agent_pending_ceiling() {
        Registered::AgentPendingFull
    } else if user >= limits.user_pending || raw_user >= limits.user_pending_ceiling() {
        Registered::UserPendingFull
    } else if recent >= limits.agent_daily {
        Registered::AgentDailyFull
    } else {
        Registered::Stored
    }
}

impl PgStore {
    /// Runs `sql` under `user_id` with `binds` in order (`None` binds NULL); the rows it touched.
    async fn wake_write(
        &self,
        user_id: &str,
        sql: &'static str,
        binds: &[Option<&str>],
    ) -> Result<u64, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let mut query = sqlx::query(sql);
        for bind in binds {
            query = query.bind(*bind);
        }
        let done = query.execute(&mut *tx).await.map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(done.rows_affected())
    }

    /// The pending wakes under `user_id` matching `filter` (binds `$1`, `$2`), by deadline.
    async fn wake_rows(
        &self,
        user_id: &str,
        filter: &str,
        binds: [Option<&str>; 2],
    ) -> Result<Vec<WakeRow>, StoreError> {
        let sql = format!(
            "SELECT {ROW_COLUMNS} FROM computer.agent_wake WHERE fired_at = 0 AND {filter} \
             ORDER BY deadline_at, id"
        );
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(binds[0])
            .bind(binds[1])
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        rows_of(&rows)
    }

    /// The cap counts of `row`'s agent and user inside `tx`, after taking the user's lock.
    async fn wake_counts(
        tx: &mut Tx,
        row: &WakeRow,
        since: i64,
        released: &[String],
    ) -> Result<Counts, sqlx::Error> {
        sqlx::query(REGISTER_LOCK)
            .bind(&row.user_id)
            .execute(&mut **tx)
            .await?;
        sqlx::query_as(COUNTS)
            .bind(&row.user_id)
            .bind(&row.agent_id)
            .bind(since.to_string())
            .bind(released)
            .fetch_one(&mut **tx)
            .await
    }

    /// Inserts `row` inside `tx`.
    async fn insert_wake(tx: &mut Tx, row: &WakeRow) -> Result<(), sqlx::Error> {
        sqlx::query(INSERT)
            .bind(&row.id)
            .bind(&row.vm_id)
            .bind(&row.agent_id)
            .bind(&row.user_id)
            .bind(&row.task_id)
            .bind(row.kind.as_str())
            .bind(row.program_name.as_deref())
            .bind(&row.note)
            .bind(row.deadline_at.to_string())
            .bind(row.created_at.to_string())
            .execute(&mut **tx)
            .await
            .map(|_| ())
    }

    /// Ends the pending wakes `filter` picks (binds `$3`, `$4`) as fired for `reason` at `now`
    /// inside `tx`; the rows that ended. The guarded update decides, so a wake fires once.
    async fn end_fired(
        tx: &mut Tx,
        filter: &str,
        binds: [&str; 2],
        reason: FiredReason,
        now: i64,
    ) -> Result<Vec<WakeRow>, sqlx::Error> {
        let sql = format!(
            "UPDATE computer.agent_wake SET fired_at = $1::text::bigint, fired_reason = $2 \
             WHERE fired_at = 0 AND {filter} RETURNING {ROW_COLUMNS}"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(now.to_string())
            .bind(reason.as_str())
            .bind(binds[0])
            .bind(binds[1])
            .fetch_all(&mut **tx)
            .await?;
        rows.iter().map(row_of).collect()
    }

    /// Appends the `computer.wake_fired` event of `fired` inside `tx`.
    async fn append_fired(tx: &mut Tx, fired: &FiredWake) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
             user_id, source, trust) VALUES ($1::text, NULL, NULL, $2, $3, now(), $4::text, $5, \
             'system')",
        )
        .bind(ulid::Ulid::generate().to_string())
        .bind(WAKE_FIRED_EVENT)
        .bind(fired.payload())
        .bind(&fired.wake.user_id)
        .bind(EVENT_SOURCE)
        .execute(&mut **tx)
        .await
        .map(|_| ())
    }

    /// In one transaction under `user_id`: ends the wakes `filter` picks as fired and appends one
    /// event each; how many fired.
    async fn fire_where(
        &self,
        user_id: &str,
        filter: &str,
        binds: [&str; 2],
        reason: FiredReason,
        now: i64,
    ) -> Result<u64, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let ended = Self::end_fired(&mut tx, filter, binds, reason, now).await?;
        for wake in &ended {
            let fired = FiredWake {
                wake: wake.clone(),
                reason,
                fired_at: now,
            };
            Self::append_fired(&mut tx, &fired).await?;
        }
        tx.commit().await?;
        Ok(u64::try_from(ended.len()).unwrap_or(u64::MAX))
    }
}

#[async_trait]
impl WakeStore for PgStore {
    async fn register_wake_releasing(
        &self,
        row: &WakeRow,
        limits: &WakeLimits,
        released: &[String],
    ) -> Result<Registered, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let since = row.created_at - limits.window_secs;
        let counts = Self::wake_counts(&mut tx, row, since, released).await;
        let found = verdict(counts.map_err(|e| backend(&e))?, limits);
        if found != Registered::Stored {
            return Ok(found);
        }
        let inserted = Self::insert_wake(&mut tx, row).await;
        inserted.map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(Registered::Stored)
    }

    async fn pending_wakes(
        &self,
        user_id: &str,
        agent_id: Option<&str>,
    ) -> Result<Vec<WakeRow>, StoreError> {
        let filter = "user_id = $1::text AND ($2::text IS NULL OR agent_id = $2::text)";
        self.wake_rows(user_id, filter, [Some(user_id), agent_id])
            .await
    }

    async fn vm_pending_wakes(&self, vm: &VmRow) -> Result<Vec<WakeRow>, StoreError> {
        let filter = "user_id = $1::text AND vm_id = $2::text";
        self.wake_rows(&vm.user_id, filter, [Some(&vm.user_id), Some(&vm.id)])
            .await
    }

    async fn cancel_wake(
        &self,
        user_id: &str,
        wake_id: &str,
        agent_id: Option<&str>,
        now: i64,
    ) -> Result<bool, StoreError> {
        let now = now.to_string();
        let binds = [Some(wake_id), agent_id, Some(now.as_str())];
        Ok(self.wake_write(user_id, CANCEL_ONE, &binds).await? > 0)
    }

    async fn cancel_agent_wakes(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
        now: i64,
    ) -> Result<u64, StoreError> {
        let now = now.to_string();
        let binds = [Some(vm_id), Some(agent_id), Some(now.as_str())];
        self.wake_write(user_id, CANCEL_AGENT, &binds).await
    }

    async fn cancel_stopped_task_wakes(&self, user_id: &str, now: i64) -> Result<u64, StoreError> {
        let now = now.to_string();
        self.wake_write(user_id, CANCEL_STOPPED, &[Some(now.as_str())])
            .await
    }

    async fn fire_wake(
        &self,
        user_id: &str,
        wake_id: &str,
        reason: FiredReason,
        now: i64,
    ) -> Result<bool, StoreError> {
        let filter = "id = $3::text AND user_id = $4::text";
        let fired = self.fire_where(user_id, filter, [wake_id, user_id], reason, now);
        Ok(fired.await.map_err(|e| backend(&e))? > 0)
    }

    async fn mark_restarted_wakes(&self, vm: &VmRow, now: i64) -> Result<u64, StoreError> {
        let (version, now) = (vm.version.to_string(), now.to_string());
        let binds = [
            Some(vm.id.as_str()),
            Some(version.as_str()),
            Some(now.as_str()),
        ];
        self.wake_write(&vm.user_id, MARK_RESTARTED, &binds).await
    }

    async fn list_pending(
        &self,
        after_deadline: i64,
        after_id: &str,
        limit: i64,
    ) -> Result<Vec<PendingWake>, StoreError> {
        let rows = sqlx::query(
            "SELECT id::text AS id, user_id::text AS user_id, vm_id::text AS vm_id, \
             agent_id::text AS agent_id, kind, deadline_at \
             FROM computer.list_pending_wakes($1::bigint, $2::text, $3::bigint::int)",
        )
        .bind(after_deadline)
        .bind(after_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| backend(&e))?;
        rows.iter()
            .map(pending_of)
            .collect::<Result<_, _>>()
            .map_err(|e| backend(&e))
    }
}

fn pending_of(r: &sqlx::postgres::PgRow) -> Result<PendingWake, sqlx::Error> {
    Ok(PendingWake {
        id: r.try_get("id")?,
        user_id: r.try_get("user_id")?,
        vm_id: r.try_get("vm_id")?,
        agent_id: r.try_get("agent_id")?,
        kind: kind_of(r)?,
        deadline_at: r.try_get("deadline_at")?,
    })
}
