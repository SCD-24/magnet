//! Row decoding and the state-change event shared by the `computer.vm` / `computer.desktop`
//! statements.

use serde_json::json;
use sqlx::postgres::PgRow;
use sqlx::Row;

use crate::machine::{VmKind, VmState};
use crate::size::VmSize;
use crate::store::{DesktopRow, DesktopState, IdleVm, Pending, StoreError, VmOp, VmRow};

use super::{backend, Tx, EVENT_SOURCE, EVENT_TYPE};

pub(super) const COLUMNS: &str =
    "id::text AS id, user_id::text AS user_id, kind, agent_id::text AS agent_id, \
     state, shared_enabled, image_version, image_digest, booted_vcpus, booted_mem_mib, \
     booted_workspace_gib, fresh_root_next, root_tainted, \
     extract(epoch FROM last_active_at)::bigint AS last_active, \
     extract(epoch FROM state_changed_at)::bigint AS state_changed, version, pending_op, \
     extract(epoch FROM pending_until)::bigint AS pending_until";

pub(super) const DESKTOP_COLUMNS: &str = "vm_id::text AS vm_id, agent_id::text AS agent_id, \
     user_id::text AS user_id, display, state";

pub(super) fn desktop_of(r: &PgRow) -> Result<DesktopRow, sqlx::Error> {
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

/// The size a VM row last cold-booted at; `None` until all three columns are written.
fn booted_of(r: &PgRow) -> Result<Option<VmSize>, sqlx::Error> {
    let vcpus: Option<i32> = r.try_get("booted_vcpus")?;
    let mem_mib: Option<i32> = r.try_get("booted_mem_mib")?;
    let workspace_gib: Option<i32> = r.try_get("booted_workspace_gib")?;
    let (Some(vcpus), Some(mem_mib), Some(workspace_gib)) = (vcpus, mem_mib, workspace_gib) else {
        return Ok(None);
    };
    let unsigned = |v: i32| u32::try_from(v).map_err(|e| sqlx::Error::Decode(Box::new(e)));
    Ok(Some(VmSize {
        vcpus: unsigned(vcpus)?,
        mem_mib: unsigned(mem_mib)?,
        workspace_gib: unsigned(workspace_gib)?,
    }))
}

pub(super) fn row_of(r: &PgRow) -> Result<VmRow, sqlx::Error> {
    let bad = |what: &str, v: &str| sqlx::Error::Decode(format!("unknown {what} {v:?}").into());
    let kind: String = r.try_get("kind")?;
    let state: String = r.try_get("state")?;
    let op: Option<String> = r.try_get("pending_op")?;
    let until: Option<i64> = r.try_get("pending_until")?;
    let pending = match (op, until) {
        (Some(op), Some(until)) => Some(Pending {
            op: VmOp::parse(&op).ok_or_else(|| bad("pending_op", &op))?,
            until,
        }),
        _ => None,
    };
    Ok(VmRow {
        id: r.try_get("id")?,
        user_id: r.try_get("user_id")?,
        kind: VmKind::parse(&kind).ok_or_else(|| bad("kind", &kind))?,
        agent_id: r.try_get("agent_id")?,
        state: VmState::parse(&state).ok_or_else(|| bad("state", &state))?,
        shared_enabled: r.try_get("shared_enabled")?,
        image_version: r.try_get("image_version")?,
        image_digest: r.try_get("image_digest")?,
        booted: booted_of(r)?,
        fresh_root_next: r.try_get("fresh_root_next")?,
        root_tainted: r.try_get("root_tainted")?,
        last_active_at: r.try_get("last_active")?,
        state_changed_at: r.try_get("state_changed")?,
        version: r.try_get("version")?,
        pending,
    })
}

/// Appends one `computer.state_changed` event inside `tx`.
pub(super) async fn insert_event(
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
    .bind(ulid::Ulid::generate().to_string())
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

pub(super) fn idle_vms(rows: &[PgRow]) -> Result<Vec<IdleVm>, StoreError> {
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
