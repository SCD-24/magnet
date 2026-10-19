//! Postgres `VmStore` (sqlx). Every tenant-scoped statement runs in a transaction that first
//! sets `app.user_id`, because `computer.vm` uses FORCED row-level security.

use async_trait::async_trait;
use serde_json::json;
use sqlx::postgres::{PgPool, PgPoolOptions, PgRow};
use sqlx::Row;

use crate::control::{ControlState, LockRow, LockStore, Next, EVENT_TYPE as CONTROL_EVENT_TYPE};
use crate::execute::{
    check, event_payload, result_summary, ActionRequest, ActionStore, Claim, Decision, Reason,
    EVENT_EXECUTED, EVENT_REFUSED, REASON_EXECUTION_FAILED, STATUS_EXECUTED, STATUS_FAILED,
    STATUS_STARTED,
};
use crate::files::{FileStore, FileWrite, Removed, Written, EVENT_CREATED, EVENT_UPDATED};
use crate::machine::{VmKind, VmState};
use crate::presign::object_key;
use crate::settings::{Change, Settings, SettingsStore, EVENT_TYPE as SETTINGS_EVENT_TYPE};
use crate::shared::{
    check_version, Caller, Cursor, NewFile, SharedError, SharedFile, SharedStore, EVENT_DELETED,
    EVENT_MOVED, EVENT_WRITTEN,
};
use crate::store::{DesktopRow, DesktopState, IdleVm, NewVm, StoreError, VmKey, VmRow, VmStore};

/// Maximum pool connections.
const MAX_CONNECTIONS: u32 = 8;
/// Postgres `insufficient_privilege` SQLSTATE, raised by a violated row-level-security check.
const INSUFFICIENT_PRIVILEGE: &str = "42501";
/// Postgres `unique_violation` SQLSTATE.
const UNIQUE_VIOLATION: &str = "23505";
/// How often a display allocation is retried after losing a race for the same number.
const DISPLAY_ATTEMPTS: usize = 5;
/// Event type appended with every state change.
pub const EVENT_TYPE: &str = "computer.state_changed";
/// Event source.
pub const EVENT_SOURCE: &str = "computer-runtime";

const COLUMNS: &str =
    "id::text AS id, user_id::text AS user_id, kind, agent_id::text AS agent_id, \
     state, shared_enabled, image_version, \
     extract(epoch FROM last_active_at)::bigint AS last_active, version";

const DESKTOP_COLUMNS: &str = "vm_id::text AS vm_id, agent_id::text AS agent_id, \
     user_id::text AS user_id, display, state";

type Tx = sqlx::Transaction<'static, sqlx::Postgres>;

fn desktop_of(r: &PgRow) -> Result<DesktopRow, sqlx::Error> {
    let state: String = r.try_get("state")?;
    Ok(DesktopRow {
        vm_id: r.try_get("vm_id")?,
        agent_id: r.try_get("agent_id")?,
        user_id: r.try_get("user_id")?,
        display: r.try_get("display")?,
        state: DesktopState::parse(&state).ok_or_else(|| {
            sqlx::Error::Decode(format!("unknown desktop state {state:?}").into())
        })?,
    })
}

/// Handle to the runtime's database.
#[derive(Clone)]
pub struct PgStore {
    pool: PgPool,
}

fn backend(e: &sqlx::Error) -> StoreError {
    StoreError::Backend(e.to_string())
}

fn code_of(e: &sqlx::Error) -> Option<String> {
    e.as_database_error()
        .and_then(sqlx::error::DatabaseError::code)
        .map(|c| c.to_string())
}

fn row_of(r: &PgRow) -> Result<VmRow, sqlx::Error> {
    let bad = |what: &str, v: &str| sqlx::Error::Decode(format!("unknown {what} {v:?}").into());
    let kind: String = r.try_get("kind")?;
    let state: String = r.try_get("state")?;
    Ok(VmRow {
        id: r.try_get("id")?,
        user_id: r.try_get("user_id")?,
        kind: VmKind::parse(&kind).ok_or_else(|| bad("kind", &kind))?,
        agent_id: r.try_get("agent_id")?,
        state: VmState::parse(&state).ok_or_else(|| bad("state", &state))?,
        shared_enabled: r.try_get("shared_enabled")?,
        image_version: r.try_get("image_version")?,
        last_active_at: r.try_get("last_active")?,
        version: r.try_get("version")?,
    })
}

impl PgStore {
    /// Connects to `url`.
    pub async fn connect(url: &str) -> Result<Self, sqlx::Error> {
        let pool = PgPoolOptions::new()
            .max_connections(MAX_CONNECTIONS)
            .connect(url)
            .await?;
        Ok(Self { pool })
    }

    /// Wraps an existing pool.
    #[must_use]
    pub fn from_pool(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Begins a transaction with `app.user_id` set for row-level security.
    async fn begin(&self, user_id: &str) -> Result<Tx, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }
}

/// Appends one `computer.state_changed` event inside `tx`.
async fn insert_event(
    tx: &mut Tx,
    row: &VmRow,
    from: Option<VmState>,
    reason: &str,
    now: i64,
) -> Result<(), sqlx::Error> {
    let payload = json!({
        "vm_id": row.id,
        "kind": row.kind.as_str(),
        "agent_id": row.agent_id,
        "from": from.map(VmState::as_str),
        "to": row.state.as_str(),
        "reason": reason,
    });
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, to_timestamp($5::bigint), \
         $6::text, $7, 'system')",
    )
    .bind(ulid::Ulid::new().to_string())
    .bind(&row.agent_id)
    .bind(EVENT_TYPE)
    .bind(payload)
    .bind(now)
    .bind(&row.user_id)
    .bind(EVENT_SOURCE)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[async_trait]
impl VmStore for PgStore {
    async fn get(&self, key: &VmKey) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(&key.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "SELECT {COLUMNS} FROM computer.vm WHERE user_id = $1::text AND kind = $2 \
             AND agent_id IS NOT DISTINCT FROM $3::text"
        );
        let row = sqlx::query(&sql)
            .bind(&key.user_id)
            .bind(key.kind.as_str())
            .bind(&key.agent_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        row.map(|r| row_of(&r)).transpose().map_err(|e| backend(&e))
    }

    async fn get_by_id(&self, user_id: &str, id: &str) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let sql =
            format!("SELECT {COLUMNS} FROM computer.vm WHERE user_id = $1::text AND id = $2::text");
        let row = sqlx::query(&sql)
            .bind(user_id)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        row.map(|r| row_of(&r)).transpose().map_err(|e| backend(&e))
    }

    async fn create(&self, new: &NewVm, now: i64) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self
            .begin(&new.key.user_id)
            .await
            .map_err(|e| backend(&e))?;
        let sql = format!(
            "INSERT INTO computer.vm (id, user_id, kind, agent_id, state, shared_enabled, \
             image_version, last_active_at) VALUES ($1::text, $2::text, $3, $4::text, 'starting', \
             false, $5, to_timestamp($6::bigint)) ON CONFLICT DO NOTHING RETURNING {COLUMNS}"
        );
        let inserted = sqlx::query(&sql)
            .bind(&new.id)
            .bind(&new.key.user_id)
            .bind(new.key.kind.as_str())
            .bind(&new.key.agent_id)
            .bind(&new.image_version)
            .bind(now)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| {
                // The tenant policy only admits isolated VMs for agents the user owns.
                if code_of(&e).as_deref() == Some(INSUFFICIENT_PRIVILEGE) {
                    StoreError::AgentNotOwned
                } else {
                    backend(&e)
                }
            })?;
        let Some(r) = inserted else {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(None);
        };
        let row = row_of(&r).map_err(|e| backend(&e))?;
        insert_event(&mut tx, &row, None, "create", now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(Some(row))
    }

    async fn transition(
        &self,
        row: &VmRow,
        to: VmState,
        reason: &str,
        now: i64,
        active: bool,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "UPDATE computer.vm SET state = $3, version = version + 1, \
             last_active_at = CASE WHEN $4 THEN to_timestamp($5::bigint) ELSE last_active_at END \
             WHERE id = $1::text AND user_id = $2::text AND version = $6 RETURNING {COLUMNS}"
        );
        let updated = sqlx::query(&sql)
            .bind(&row.id)
            .bind(&row.user_id)
            .bind(to.as_str())
            .bind(active)
            .bind(now)
            .bind(row.version)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        let Some(r) = updated else {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(None);
        };
        let new_row = row_of(&r).map_err(|e| backend(&e))?;
        insert_event(&mut tx, &new_row, Some(row.state), reason, now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(Some(new_row))
    }

    async fn shared_setting(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError> {
        // The one settings reader (RLS-scoped); a missing row is the default, i.e. off.
        Ok(SettingsStore::get(self, user_id, agent_id)
            .await?
            .shared_enabled)
    }

    async fn set_shared_enabled(
        &self,
        row: &VmRow,
        enabled: bool,
        _now: i64,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "UPDATE computer.vm SET shared_enabled = $3, version = version + 1 \
             WHERE id = $1::text AND user_id = $2::text AND version = $4 RETURNING {COLUMNS}"
        );
        let updated = sqlx::query(&sql)
            .bind(&row.id)
            .bind(&row.user_id)
            .bind(enabled)
            .bind(row.version)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        updated
            .map(|r| row_of(&r))
            .transpose()
            .map_err(|e| backend(&e))
    }

    async fn touch(&self, row: &VmRow, now: i64) -> Result<(), StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(
            "UPDATE computer.vm SET last_active_at = to_timestamp($3::bigint) \
             WHERE id = $1::text AND user_id = $2::text",
        )
        .bind(&row.id)
        .bind(&row.user_id)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn open_desktop(&self, vm: &VmRow, agent_id: &str) -> Result<DesktopRow, StoreError> {
        // The lowest free display is chosen inside the statement; two callers racing for the
        // same number hit UNIQUE (vm_id, display) and the loser simply retries.
        let sql = format!(
            "INSERT INTO computer.desktop (vm_id, agent_id, user_id, display, state) \
             SELECT $1::text, $2::text, $3::text, \
               (SELECT n FROM generate_series(1, (SELECT COALESCE(MAX(display), 0) + 1 \
                  FROM computer.desktop WHERE vm_id = $1::text)) AS n \
                WHERE n NOT IN (SELECT display FROM computer.desktop WHERE vm_id = $1::text) \
                ORDER BY n LIMIT 1), 'active' \
             WHERE EXISTS (SELECT 1 FROM registry.agent WHERE id = $2::text \
                           AND owner_id = $3::text) \
             ON CONFLICT (vm_id, agent_id) DO UPDATE SET state = 'active' \
             RETURNING {DESKTOP_COLUMNS}"
        );
        let mut last = StoreError::Backend("display allocation kept colliding".into());
        for _ in 0..DISPLAY_ATTEMPTS {
            let mut tx = self.begin(&vm.user_id).await.map_err(|e| backend(&e))?;
            let res = sqlx::query(&sql)
                .bind(&vm.id)
                .bind(agent_id)
                .bind(&vm.user_id)
                .fetch_optional(&mut *tx)
                .await;
            match res {
                Ok(Some(r)) => {
                    let row = desktop_of(&r).map_err(|e| backend(&e))?;
                    tx.commit().await.map_err(|e| backend(&e))?;
                    return Ok(row);
                }
                Ok(None) => return Err(StoreError::AgentNotOwned),
                Err(e) if code_of(&e).as_deref() == Some(UNIQUE_VIOLATION) => last = backend(&e),
                Err(e) => return Err(backend(&e)),
            }
        }
        Err(last)
    }

    async fn desktop(&self, vm: &VmRow, agent_id: &str) -> Result<Option<DesktopRow>, StoreError> {
        let mut tx = self.begin(&vm.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "SELECT {DESKTOP_COLUMNS} FROM computer.desktop \
             WHERE vm_id = $1::text AND agent_id = $2::text"
        );
        let row = sqlx::query(&sql)
            .bind(&vm.id)
            .bind(agent_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        row.map(|r| desktop_of(&r))
            .transpose()
            .map_err(|e| backend(&e))
    }

    async fn set_desktop_state(
        &self,
        vm: &VmRow,
        agent_id: &str,
        state: DesktopState,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(&vm.user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(
            "UPDATE computer.desktop SET state = $3 \
             WHERE vm_id = $1::text AND agent_id = $2::text",
        )
        .bind(&vm.id)
        .bind(agent_id)
        .bind(state.as_str())
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn list_idle(
        &self,
        state: VmState,
        before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError> {
        // Cross-tenant by design: the SECURITY DEFINER function is the only way to see rows
        // before any `app.user_id` is known.
        let rows = sqlx::query(
            "SELECT id::text AS id, user_id::text AS user_id \
             FROM computer.list_idle_vms($1, to_timestamp($2::bigint), $3::bigint::int)",
        )
        .bind(state.as_str())
        .bind(before)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| backend(&e))?;
        rows.iter()
            .map(|r| {
                Ok(IdleVm {
                    id: r.try_get("id")?,
                    user_id: r.try_get("user_id")?,
                })
            })
            .collect::<Result<_, sqlx::Error>>()
            .map_err(|e| backend(&e))
    }
}

const SETTINGS_COLUMNS: &str = "isolated, shared_enabled, version";

fn settings_of(r: &PgRow) -> Result<Settings, sqlx::Error> {
    Ok(Settings {
        isolated: r.try_get("isolated")?,
        shared_enabled: r.try_get("shared_enabled")?,
        version: r.try_get("version")?,
    })
}

/// Appends one `computer.settings_changed` event inside `tx`.
async fn insert_settings_event(
    tx: &mut Tx,
    user_id: &str,
    agent_id: &str,
    saved: &Settings,
    now: i64,
) -> Result<(), sqlx::Error> {
    let payload = json!({
        "agent_id": agent_id,
        "isolated": saved.isolated,
        "shared_enabled": saved.shared_enabled,
        "version": saved.version,
    });
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, to_timestamp($5::bigint), \
         $6::text, $7, 'system')",
    )
    .bind(ulid::Ulid::new().to_string())
    .bind(agent_id)
    .bind(SETTINGS_EVENT_TYPE)
    .bind(payload)
    .bind(now)
    .bind(user_id)
    .bind(EVENT_SOURCE)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[async_trait]
impl SettingsStore for PgStore {
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<Settings, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "SELECT {SETTINGS_COLUMNS} FROM computer.agent_settings \
             WHERE user_id = $1::text AND agent_id = $2::text"
        );
        let row = sqlx::query(&sql)
            .bind(user_id)
            .bind(agent_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        row.map(|r| settings_of(&r))
            .transpose()
            .map(|s| s.unwrap_or(Settings::DEFAULT))
            .map_err(|e| backend(&e))
    }

    async fn save(
        &self,
        user_id: &str,
        agent_id: &str,
        change: &Change,
        now: i64,
    ) -> Result<Option<Settings>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        // Version 0 means no row yet: insert (a concurrent first writer wins the conflict);
        // otherwise compare-and-set on the version.
        let res = if change.expected_version == 0 {
            let sql = format!(
                "INSERT INTO computer.agent_settings (user_id, agent_id, isolated, shared_enabled, \
                 updated_at) VALUES ($1::text, $2::text, $3, $4, to_timestamp($5::bigint)) \
                 ON CONFLICT (user_id, agent_id) DO NOTHING RETURNING {SETTINGS_COLUMNS}"
            );
            sqlx::query(&sql)
                .bind(user_id)
                .bind(agent_id)
                .bind(change.isolated)
                .bind(change.shared_enabled)
                .bind(now)
                .fetch_optional(&mut *tx)
                .await
        } else {
            let sql = format!(
                "UPDATE computer.agent_settings SET isolated = $3, shared_enabled = $4, \
                 version = version + 1, updated_at = to_timestamp($5::bigint) \
                 WHERE user_id = $1::text AND agent_id = $2::text AND version = $6 \
                 RETURNING {SETTINGS_COLUMNS}"
            );
            sqlx::query(&sql)
                .bind(user_id)
                .bind(agent_id)
                .bind(change.isolated)
                .bind(change.shared_enabled)
                .bind(now)
                .bind(change.expected_version)
                .fetch_optional(&mut *tx)
                .await
        };
        let saved = res.map_err(|e| {
            // The tenant policy only admits settings for agents the user owns.
            if code_of(&e).as_deref() == Some(INSUFFICIENT_PRIVILEGE) {
                StoreError::AgentNotOwned
            } else {
                backend(&e)
            }
        })?;
        let Some(r) = saved else {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(None);
        };
        let settings = settings_of(&r).map_err(|e| backend(&e))?;
        insert_settings_event(&mut tx, user_id, agent_id, &settings, now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(Some(settings))
    }
}

const CONTROL_COLUMNS: &str = "user_id::text AS user_id, agent_id::text AS agent_id, state, \
     version, extract(epoch FROM expires_at)::bigint AS expires_at, warned";

fn lock_of(r: &PgRow) -> Result<LockRow, sqlx::Error> {
    let state: String = r.try_get("state")?;
    Ok(LockRow {
        user_id: r.try_get("user_id")?,
        agent_id: r.try_get("agent_id")?,
        state: ControlState::parse(&state).ok_or_else(|| {
            sqlx::Error::Decode(format!("unknown control state {state:?}").into())
        })?,
        version: r.try_get("version")?,
        expires_at: r.try_get("expires_at")?,
        warned: r.try_get("warned")?,
    })
}

/// Appends one `computer.control_changed` event inside `tx`.
async fn insert_control_event(
    tx: &mut Tx,
    row: &LockRow,
    from: ControlState,
    reason: &str,
    now: i64,
) -> Result<(), sqlx::Error> {
    let payload = json!({
        "agent_id": row.agent_id,
        "from": from.as_str(),
        "to": row.state.as_str(),
        "holder": row.holder(),
        "version": row.version,
        "expires_at": row.expires_at,
        "reason": reason,
    });
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, to_timestamp($5::bigint), \
         $6::text, $7, 'system')",
    )
    .bind(ulid::Ulid::new().to_string())
    .bind(&row.agent_id)
    .bind(CONTROL_EVENT_TYPE)
    .bind(payload)
    .bind(now)
    .bind(&row.user_id)
    .bind(EVENT_SOURCE)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[async_trait]
impl LockStore for PgStore {
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<LockRow, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "SELECT {CONTROL_COLUMNS} FROM computer.control_lock \
             WHERE user_id = $1::text AND agent_id = $2::text"
        );
        let row = sqlx::query(&sql)
            .bind(user_id)
            .bind(agent_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        match row {
            Some(r) => lock_of(&r).map_err(|e| backend(&e)),
            None => Ok(LockRow::initial(user_id, agent_id)),
        }
    }

    async fn transition(
        &self,
        row: &LockRow,
        next: &Next,
        now: i64,
    ) -> Result<Option<LockRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let holder = if next.state.blocks_agent() {
            &row.user_id
        } else {
            &row.agent_id
        };
        // Version 0 means no row yet: insert (a concurrent first writer wins the conflict);
        // otherwise compare-and-set on the version.
        let sql = if row.version == 0 {
            format!(
                "INSERT INTO computer.control_lock (user_id, agent_id, state, holder, version, \
                 expires_at, updated_at) VALUES ($1::text, $2::text, $3, $4::text, 1, \
                 to_timestamp($5::bigint), to_timestamp($6::bigint)) \
                 ON CONFLICT DO NOTHING RETURNING {CONTROL_COLUMNS}"
            )
        } else {
            format!(
                "UPDATE computer.control_lock SET state = $3, holder = $4::text, \
                 version = version + 1, expires_at = to_timestamp($5::bigint), warned = false, \
                 updated_at = to_timestamp($6::bigint) \
                 WHERE user_id = $1::text AND agent_id = $2::text AND version = $7 \
                 RETURNING {CONTROL_COLUMNS}"
            )
        };
        let updated = sqlx::query(&sql)
            .bind(&row.user_id)
            .bind(&row.agent_id)
            .bind(next.state.as_str())
            .bind(holder)
            .bind(next.expires_at)
            .bind(now)
            .bind(row.version)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| {
                // The tenant policy only admits locks of agents the user owns.
                if code_of(&e).as_deref() == Some(INSUFFICIENT_PRIVILEGE) {
                    StoreError::AgentNotOwned
                } else {
                    backend(&e)
                }
            })?;
        let Some(r) = updated else {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(None);
        };
        let new_row = lock_of(&r).map_err(|e| backend(&e))?;
        insert_control_event(&mut tx, &new_row, row.state, next.reason, now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(Some(new_row))
    }

    async fn extend(&self, row: &LockRow, expires_at: i64) -> Result<(), StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(
            "UPDATE computer.control_lock SET expires_at = to_timestamp($3::bigint), \
             warned = false WHERE user_id = $1::text AND agent_id = $2::text \
             AND version = $4 AND state = 'user'",
        )
        .bind(&row.user_id)
        .bind(&row.agent_id)
        .bind(expires_at)
        .bind(row.version)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn warn(&self, row: &LockRow, now: i64) -> Result<Option<LockRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "UPDATE computer.control_lock SET warned = true \
             WHERE user_id = $1::text AND agent_id = $2::text AND version = $3 \
             AND state = 'user' AND NOT warned RETURNING {CONTROL_COLUMNS}"
        );
        let updated = sqlx::query(&sql)
            .bind(&row.user_id)
            .bind(&row.agent_id)
            .bind(row.version)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        let Some(r) = updated else {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(None);
        };
        let new_row = lock_of(&r).map_err(|e| backend(&e))?;
        insert_control_event(&mut tx, &new_row, row.state, "idle_warning", now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(Some(new_row))
    }

    async fn list_due(
        &self,
        now: i64,
        warn_ahead: i64,
        limit: i64,
    ) -> Result<Vec<(String, String)>, StoreError> {
        // Cross-tenant by design: the SECURITY DEFINER function is the only way to see rows
        // before any `app.user_id` is known.
        let rows = sqlx::query(
            "SELECT user_id::text AS user_id, agent_id::text AS agent_id \
             FROM computer.list_due_locks(to_timestamp($1::bigint), $2::bigint::int, \
             $3::bigint::int)",
        )
        .bind(now)
        .bind(warn_ahead)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| backend(&e))?;
        rows.iter()
            .map(|r| Ok((r.try_get("user_id")?, r.try_get("agent_id")?)))
            .collect::<Result<_, sqlx::Error>>()
            .map_err(|e| backend(&e))
    }
}

const FILE_COLUMNS: &str = "id::text AS id, path, object_key, size_bytes, content_type, sha256, \
     version, updated_by, (extract(epoch FROM updated_at) * 1000000)::bigint AS micros";

fn shared_err(e: &sqlx::Error) -> SharedError {
    SharedError::Backend(e.to_string())
}

fn file_of(r: &PgRow) -> Result<SharedFile, sqlx::Error> {
    Ok(SharedFile {
        id: r.try_get("id")?,
        path: r.try_get("path")?,
        object_key: r.try_get("object_key")?,
        size_bytes: i64::from(r.try_get::<i32, _>("size_bytes")?),
        content_type: r.try_get("content_type")?,
        sha256: r.try_get("sha256")?,
        version: r.try_get("version")?,
        updated_by: r.try_get("updated_by")?,
        updated_at_micros: r.try_get("micros")?,
    })
}

/// Serialises one user's shared-file writers until the transaction ends. Held before any read,
/// so quota and version checks see every earlier writer's result. It is the very lock the
/// platform API's `putSharedFile` takes for its quota check (`packages/db/src/shared-files.ts`),
/// so both writers exclude each other; the unique `(user_id, path)` index still keeps paths
/// consistent for any writer that does not take it.
async fn lock_user(tx: &mut Tx, user_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('shared_file_quota:' || $1::text, 0))",
    )
    .bind(user_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn file_at(
    tx: &mut Tx,
    user_id: &str,
    path: &str,
) -> Result<Option<SharedFile>, sqlx::Error> {
    let sql = format!(
        "SELECT {FILE_COLUMNS} FROM computer.shared_file WHERE user_id = $1::text AND path = $2"
    );
    sqlx::query(&sql)
        .bind(user_id)
        .bind(path)
        .fetch_optional(&mut **tx)
        .await?
        .map(|r| file_of(&r))
        .transpose()
}

async fn used_bytes(tx: &mut Tx, user_id: &str) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM computer.shared_file \
         WHERE user_id = $1::text",
    )
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await
}

/// Appends the untrusted audit event of a change made by `caller`'s agent.
async fn insert_shared_event(
    tx: &mut Tx,
    caller: &Caller,
    event_type: &str,
    payload: serde_json::Value,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, clock_timestamp(), \
         $5::text, $6, 'untrusted')",
    )
    .bind(ulid::Ulid::new().to_string())
    .bind(&caller.agent_id)
    .bind(event_type)
    .bind(payload)
    .bind(&caller.user_id)
    .bind(caller.actor())
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn check_quota(used: i64, replaced: i64, size: i64, quota: i64) -> Result<(), SharedError> {
    if used - replaced + size > quota {
        Err(SharedError::QuotaExceeded)
    } else {
        Ok(())
    }
}

#[async_trait]
impl SharedStore for PgStore {
    async fn check_write(
        &self,
        user_id: &str,
        path: &str,
        size_bytes: i64,
        expected_version: Option<i32>,
        quota: i64,
    ) -> Result<(), SharedError> {
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        lock_user(&mut tx, user_id)
            .await
            .map_err(|e| shared_err(&e))?;
        let current = file_at(&mut tx, user_id, path)
            .await
            .map_err(|e| shared_err(&e))?;
        check_version(expected_version, current.as_ref().map(|f| f.version))?;
        let used = used_bytes(&mut tx, user_id)
            .await
            .map_err(|e| shared_err(&e))?;
        tx.rollback().await.map_err(|e| shared_err(&e))?;
        check_quota(used, current.map_or(0, |f| f.size_bytes), size_bytes, quota)
    }

    async fn commit(
        &self,
        caller: &Caller,
        file: &NewFile,
        expected_version: Option<i32>,
        quota: i64,
    ) -> Result<SharedFile, SharedError> {
        let user = caller.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        lock_user(&mut tx, user).await.map_err(|e| shared_err(&e))?;
        let current = file_at(&mut tx, user, &file.path)
            .await
            .map_err(|e| shared_err(&e))?;
        check_version(expected_version, current.as_ref().map(|f| f.version))?;
        let spent = used_bytes(&mut tx, user)
            .await
            .map_err(|e| shared_err(&e))?;
        check_quota(
            spent,
            current.as_ref().map_or(0, |f| f.size_bytes),
            file.size_bytes,
            quota,
        )?;
        let key = object_key(user, &file.sha256);
        let row = if current.is_some() {
            let sql = format!(
                "UPDATE computer.shared_file SET object_key = $3, size_bytes = $4::bigint::int, \
                 content_type = $5, sha256 = $6, version = version + 1, updated_by = $7, \
                 updated_at = clock_timestamp() \
                 WHERE user_id = $1::text AND path = $2 RETURNING {FILE_COLUMNS}"
            );
            sqlx::query(&sql)
                .bind(user)
                .bind(&file.path)
                .bind(&key)
                .bind(file.size_bytes)
                .bind(&file.content_type)
                .bind(&file.sha256)
                .bind(caller.actor())
                .fetch_one(&mut *tx)
                .await
        } else {
            let sql = format!(
                "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, \
                 content_type, sha256, updated_by, created_at, updated_at) \
                 VALUES ($1::text, $2::text, $3, $4, $5::bigint::int, $6, $7, $8, \
                 clock_timestamp(), clock_timestamp()) RETURNING {FILE_COLUMNS}"
            );
            sqlx::query(&sql)
                .bind(ulid::Ulid::new().to_string())
                .bind(user)
                .bind(&file.path)
                .bind(&key)
                .bind(file.size_bytes)
                .bind(&file.content_type)
                .bind(&file.sha256)
                .bind(caller.actor())
                .fetch_one(&mut *tx)
                .await
        }
        .map_err(|e| {
            if code_of(&e).as_deref() == Some(UNIQUE_VIOLATION) {
                SharedError::VersionConflict
            } else {
                shared_err(&e)
            }
        })?;
        let row = file_of(&row).map_err(|e| shared_err(&e))?;
        let payload = json!({
            "path": row.path, "sha256": row.sha256, "size_bytes": row.size_bytes,
            "content_type": row.content_type, "version": row.version, "vm_id": caller.vm_id,
        });
        insert_shared_event(&mut tx, caller, EVENT_WRITTEN, payload)
            .await
            .map_err(|e| shared_err(&e))?;
        tx.commit().await.map_err(|e| shared_err(&e))?;
        Ok(row)
    }

    async fn rename(
        &self,
        caller: &Caller,
        from: &str,
        to: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        let user = caller.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        lock_user(&mut tx, user).await.map_err(|e| shared_err(&e))?;
        let source = file_at(&mut tx, user, from)
            .await
            .map_err(|e| shared_err(&e))?
            .ok_or(SharedError::NotFound)?;
        check_version(expected_version, Some(source.version))?;
        if file_at(&mut tx, user, to)
            .await
            .map_err(|e| shared_err(&e))?
            .is_some()
        {
            return Err(SharedError::Exists);
        }
        let sql = format!(
            "UPDATE computer.shared_file SET path = $3, version = version + 1, updated_by = $4, \
             updated_at = clock_timestamp() WHERE user_id = $1::text AND path = $2 \
             RETURNING {FILE_COLUMNS}"
        );
        let row = sqlx::query(&sql)
            .bind(user)
            .bind(from)
            .bind(to)
            .bind(caller.actor())
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| {
                if code_of(&e).as_deref() == Some(UNIQUE_VIOLATION) {
                    SharedError::Exists
                } else {
                    shared_err(&e)
                }
            })?;
        let row = file_of(&row).map_err(|e| shared_err(&e))?;
        let payload = json!({
            "from": from, "to": to, "sha256": row.sha256, "version": row.version,
            "vm_id": caller.vm_id,
        });
        insert_shared_event(&mut tx, caller, EVENT_MOVED, payload)
            .await
            .map_err(|e| shared_err(&e))?;
        tx.commit().await.map_err(|e| shared_err(&e))?;
        Ok(row)
    }

    async fn remove(
        &self,
        caller: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        let user = caller.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        lock_user(&mut tx, user).await.map_err(|e| shared_err(&e))?;
        let current = file_at(&mut tx, user, path)
            .await
            .map_err(|e| shared_err(&e))?
            .ok_or(SharedError::NotFound)?;
        check_version(expected_version, Some(current.version))?;
        sqlx::query("DELETE FROM computer.shared_file WHERE user_id = $1::text AND path = $2")
            .bind(user)
            .bind(path)
            .execute(&mut *tx)
            .await
            .map_err(|e| shared_err(&e))?;
        let payload = json!({
            "path": path, "sha256": current.sha256, "version": current.version,
            "vm_id": caller.vm_id,
        });
        insert_shared_event(&mut tx, caller, EVENT_DELETED, payload)
            .await
            .map_err(|e| shared_err(&e))?;
        tx.commit().await.map_err(|e| shared_err(&e))?;
        Ok(current)
    }

    async fn changes(
        &self,
        user_id: &str,
        after: &Cursor,
        limit: i64,
    ) -> Result<Vec<SharedFile>, SharedError> {
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        let sql = format!(
            "SELECT {FILE_COLUMNS} FROM computer.shared_file WHERE user_id = $1::text \
             AND ((extract(epoch FROM updated_at) * 1000000)::bigint, id::text COLLATE \"C\") \
                 > ($2::bigint, $3::text COLLATE \"C\") \
             ORDER BY micros, id::text COLLATE \"C\" LIMIT $4"
        );
        let rows = sqlx::query(&sql)
            .bind(user_id)
            .bind(after.micros)
            .bind(&after.id)
            .bind(limit)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| shared_err(&e))?;
        tx.rollback().await.map_err(|e| shared_err(&e))?;
        rows.iter()
            .map(file_of)
            .collect::<Result<_, _>>()
            .map_err(|e| shared_err(&e))
    }
}

/// Whether any row of `user_id` still points at `key`.
async fn object_in_use(tx: &mut Tx, user_id: &str, key: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM computer.shared_file \
         WHERE user_id = $1::text AND object_key = $2)",
    )
    .bind(user_id)
    .bind(key)
    .fetch_one(&mut **tx)
    .await
}

fn file_event_payload(f: &SharedFile) -> serde_json::Value {
    json!({
        "path": f.path, "version": f.version, "size_bytes": f.size_bytes, "sha256": f.sha256,
    })
}

#[async_trait]
impl FileStore for PgStore {
    async fn get(&self, user_id: &str, path: &str) -> Result<Option<SharedFile>, SharedError> {
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        let found = file_at(&mut tx, user_id, path)
            .await
            .map_err(|e| shared_err(&e))?;
        tx.rollback().await.map_err(|e| shared_err(&e))?;
        Ok(found)
    }

    async fn list(
        &self,
        user_id: &str,
        prefix: &str,
        after: Option<&str>,
        limit: i64,
    ) -> Result<Vec<SharedFile>, SharedError> {
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        let sql = format!(
            "SELECT {FILE_COLUMNS} FROM computer.shared_file WHERE user_id = $1::text \
             AND starts_with(path COLLATE \"C\", $2::text COLLATE \"C\") \
             AND ($3::text IS NULL OR path COLLATE \"C\" > $3::text COLLATE \"C\") \
             ORDER BY path COLLATE \"C\" LIMIT $4"
        );
        let rows = sqlx::query(&sql)
            .bind(user_id)
            .bind(prefix)
            .bind(after)
            .bind(limit)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| shared_err(&e))?;
        tx.rollback().await.map_err(|e| shared_err(&e))?;
        rows.iter()
            .map(file_of)
            .collect::<Result<_, _>>()
            .map_err(|e| shared_err(&e))
    }

    async fn write(&self, agent: &Caller, w: &FileWrite) -> Result<Written, SharedError> {
        let user = agent.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        lock_user(&mut tx, user).await.map_err(|e| shared_err(&e))?;
        let current = file_at(&mut tx, user, &w.path)
            .await
            .map_err(|e| shared_err(&e))?;
        check_version(w.expected_version, current.as_ref().map(|f| f.version))?;
        let replaced = current.as_ref().map_or(0, |f| f.size_bytes);
        let spent = used_bytes(&mut tx, user)
            .await
            .map_err(|e| shared_err(&e))?;
        check_quota(spent, replaced, w.size_bytes, w.user_quota)?;
        let in_folder: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM computer.shared_file \
             WHERE user_id = $1::text AND starts_with(path COLLATE \"C\", $2::text COLLATE \"C\")",
        )
        .bind(user)
        .bind(&w.folder)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| shared_err(&e))?;
        check_quota(in_folder, replaced, w.size_bytes, w.folder_quota)?;
        let row = if current.is_some() {
            let sql = format!(
                "UPDATE computer.shared_file SET object_key = $3, size_bytes = $4::bigint::int, \
                 content_type = $5, sha256 = $6, version = version + 1, updated_by = $7, \
                 updated_at = clock_timestamp() \
                 WHERE user_id = $1::text AND path = $2 RETURNING {FILE_COLUMNS}"
            );
            sqlx::query(&sql)
                .bind(user)
                .bind(&w.path)
                .bind(&w.object_key)
                .bind(w.size_bytes)
                .bind(&w.content_type)
                .bind(&w.sha256)
                .bind(agent.actor())
                .fetch_one(&mut *tx)
                .await
        } else {
            let sql = format!(
                "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, \
                 content_type, sha256, updated_by, created_at, updated_at) \
                 VALUES ($1::text, $2::text, $3, $4, $5::bigint::int, $6, $7, $8, \
                 clock_timestamp(), clock_timestamp()) RETURNING {FILE_COLUMNS}"
            );
            sqlx::query(&sql)
                .bind(ulid::Ulid::new().to_string())
                .bind(user)
                .bind(&w.path)
                .bind(&w.object_key)
                .bind(w.size_bytes)
                .bind(&w.content_type)
                .bind(&w.sha256)
                .bind(agent.actor())
                .fetch_one(&mut *tx)
                .await
        }
        .map_err(|e| {
            if code_of(&e).as_deref() == Some(UNIQUE_VIOLATION) {
                SharedError::VersionConflict
            } else {
                shared_err(&e)
            }
        })?;
        let file = file_of(&row).map_err(|e| shared_err(&e))?;
        let created = current.is_none();
        let kind = if created {
            EVENT_CREATED
        } else {
            EVENT_UPDATED
        };
        insert_shared_event(&mut tx, agent, kind, file_event_payload(&file))
            .await
            .map_err(|e| shared_err(&e))?;
        let discard = match &current {
            Some(old)
                if !object_in_use(&mut tx, user, &old.object_key)
                    .await
                    .map_err(|e| shared_err(&e))? =>
            {
                Some(old.object_key.clone())
            }
            _ => None,
        };
        tx.commit().await.map_err(|e| shared_err(&e))?;
        Ok(Written {
            file,
            created,
            discard,
        })
    }

    async fn remove(
        &self,
        agent: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<Removed, SharedError> {
        let user = agent.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        lock_user(&mut tx, user).await.map_err(|e| shared_err(&e))?;
        let current = file_at(&mut tx, user, path)
            .await
            .map_err(|e| shared_err(&e))?
            .ok_or(SharedError::NotFound)?;
        check_version(expected_version, Some(current.version))?;
        sqlx::query("DELETE FROM computer.shared_file WHERE user_id = $1::text AND path = $2")
            .bind(user)
            .bind(path)
            .execute(&mut *tx)
            .await
            .map_err(|e| shared_err(&e))?;
        insert_shared_event(&mut tx, agent, EVENT_DELETED, file_event_payload(&current))
            .await
            .map_err(|e| shared_err(&e))?;
        let discard = if object_in_use(&mut tx, user, &current.object_key)
            .await
            .map_err(|e| shared_err(&e))?
        {
            None
        } else {
            Some(current.object_key.clone())
        };
        tx.commit().await.map_err(|e| shared_err(&e))?;
        Ok(Removed {
            file: current,
            discard,
        })
    }
}

/// Appends one computer action audit event inside `tx`. The payload carries identifiers only.
async fn insert_action_event(
    tx: &mut Tx,
    req: &ActionRequest,
    event_type: &str,
    reason: Option<&str>,
    now: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, to_timestamp($5::bigint), \
         $6::text, $7, 'system')",
    )
    .bind(ulid::Ulid::new().to_string())
    .bind(&req.agent_id)
    .bind(event_type)
    .bind(event_payload(req, reason))
    .bind(now)
    .bind(&req.user_id)
    .bind(EVENT_SOURCE)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn decision_of(r: &PgRow) -> Result<Decision, sqlx::Error> {
    let outcome: String = r.try_get("outcome")?;
    Ok(Decision {
        user_id: r.try_get("user_id")?,
        agent_id: r.try_get("agent_id")?,
        task_id: r.try_get("task_id")?,
        request_id: r.try_get("request_id")?,
        tool_ref: r.try_get("tool_ref")?,
        action_hash: r.try_get("action_hash")?,
        allowed: outcome == "allow",
        superseded: r.try_get("superseded")?,
        decided_at: r.try_get("decided")?,
    })
}

#[async_trait]
impl ActionStore for PgStore {
    async fn claim(
        &self,
        req: &ActionRequest,
        held_by_user: bool,
        now: i64,
        ttl: i64,
    ) -> Result<Result<Claim, Reason>, StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        let found = sqlx::query(
            "SELECT user_id::text AS user_id, agent_id::text AS agent_id, \
             task_id::text AS task_id, request_id::text AS request_id, tool_ref, action_hash, \
             outcome, superseded_at IS NOT NULL AS superseded, \
             extract(epoch FROM decided_at)::bigint AS decided \
             FROM policy.policy_decision WHERE id = $1::text",
        )
        .bind(&req.decision_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| backend(&e))?
        .map(|r| decision_of(&r))
        .transpose()
        .map_err(|e| backend(&e))?;
        // A decision executed to completion is answered from the record, whatever its age.
        if check(found.as_ref(), req, now, i64::MAX).is_ok() {
            let done: Option<Option<String>> = sqlx::query_scalar(
                "SELECT result_summary FROM computer.action_execution \
                 WHERE decision_id = $1::text AND status = $2",
            )
            .bind(&req.decision_id)
            .bind(STATUS_EXECUTED)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
            if let Some(Some(summary)) = done {
                tx.commit().await.map_err(|e| backend(&e))?;
                return Ok(Ok(Claim::Executed(summary)));
            }
        }
        let mut verdict = check(found.as_ref(), req, now, ttl);
        if verdict.is_ok() && held_by_user {
            verdict = Err(Reason::ControlHeldByUser);
        }
        if verdict.is_ok() {
            // The primary key arbitrates concurrent claims: the loser waits for the winner's
            // commit and then inserts nothing.
            let inserted = sqlx::query(
                "INSERT INTO computer.action_execution (decision_id, user_id, agent_id, status) \
                 VALUES ($1::text, $2::text, $3::text, $4) ON CONFLICT (decision_id) DO NOTHING",
            )
            .bind(&req.decision_id)
            .bind(&req.user_id)
            .bind(&req.agent_id)
            .bind(STATUS_STARTED)
            .execute(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
            if inserted.rows_affected() == 0 {
                verdict = Err(Reason::DecisionUsed);
            }
        }
        if let Err(reason) = verdict {
            insert_action_event(&mut tx, req, EVENT_REFUSED, Some(reason.as_str()), now)
                .await
                .map_err(|e| backend(&e))?;
        }
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(verdict.map(|()| Claim::Run))
    }

    async fn finish(
        &self,
        req: &ActionRequest,
        executed: bool,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        let (status, event_type, reason) = if executed {
            (STATUS_EXECUTED, EVENT_EXECUTED, None)
        } else {
            (STATUS_FAILED, EVENT_REFUSED, Some(REASON_EXECUTION_FAILED))
        };
        sqlx::query(
            "UPDATE computer.action_execution SET status = $2, result_summary = $3, \
             finished_at = to_timestamp($4::bigint) WHERE decision_id = $1::text",
        )
        .bind(&req.decision_id)
        .bind(status)
        .bind(executed.then(|| result_summary(req)))
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        insert_action_event(&mut tx, req, event_type, reason, now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }
}
