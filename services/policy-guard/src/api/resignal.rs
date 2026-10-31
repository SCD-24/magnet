//! Re-delivery of approval decision signals that failed after the decision committed.
//!
//! The decider signals the task workflow once; if that fails the decision is committed but
//! `signalled_at` stays NULL. This sweep finds such approvals across all users and signals
//! them again. The workflow dedupes per approval id, so a repeat signal is harmless.
//!
//! Known limit: a decision made seconds before the approval's TTL can still expire before the
//! next tick, because `policy.unsignalled_approvals` only returns unexpired approvals.

use std::sync::Arc;
use std::time::Duration;

use super::approval::{signal, Actor};
use super::Deps;
use crate::config::{
    RESIGNAL_BACKOFF_MAX, RESIGNAL_BACKOFF_MIN, RESIGNAL_BATCH, RESIGNAL_INTERVAL, RESIGNAL_TIMEOUT,
};
use crate::store::{self, ApprovalDetail, UnsignalledApproval};
use crate::token::next_delay;

/// The approval as `signal` needs it; only the ids are known to the sweep.
fn detail_of(row: &UnsignalledApproval) -> ApprovalDetail {
    ApprovalDetail {
        id: row.id.clone(),
        task_id: row.task_id.clone(),
        agent_id: String::new(),
        request_id: String::new(),
        status: row.status.clone(),
        expired: false,
        action_hash: Vec::new(),
        risk_class: String::new(),
        action: serde_json::Value::Null,
    }
}

/// Signals every unconfirmed decided approval once; a delivered one is marked in a transaction
/// scoped to its own user. Returns how many approvals were found (and attempted), not how many
/// deliveries succeeded: a failed signal is logged and picked up by the next sweep.
pub async fn resignal_once(d: &Deps) -> Result<usize, sqlx::Error> {
    let rows = store::unsignalled_approvals(&d.store, RESIGNAL_BATCH).await?;
    for row in &rows {
        let actor = Actor {
            user_id: row.user_id.clone(),
            step_up: false,
        };
        signal(d, &actor, &detail_of(row), row.status == "approved").await;
    }
    Ok(rows.len())
}

/// [`resignal_once`] bounded by `limit`; a timeout is a failure.
async fn resignal_bounded(d: &Deps, limit: Duration) -> Result<usize, sqlx::Error> {
    tokio::time::timeout(limit, resignal_once(d))
        .await
        .unwrap_or_else(|_| Err(sqlx::Error::PoolTimedOut))
}

/// Sweeps forever on a timer. Failures back off (doubling, capped) but never stop the loop.
pub async fn run_resignal_loop(deps: Arc<Deps>) {
    let backoff = (RESIGNAL_BACKOFF_MIN, RESIGNAL_BACKOFF_MAX);
    let mut delay: Option<Duration> = None;
    loop {
        let ok = match resignal_bounded(&deps, RESIGNAL_TIMEOUT).await {
            Ok(found) => {
                tracing::info!(found, "approval resignal sweep");
                true
            }
            Err(e) => {
                tracing::warn!(error = %e, "approval resignal sweep failed; will retry");
                false
            }
        };
        let wait = next_delay(delay, ok, RESIGNAL_INTERVAL, backoff);
        delay = if ok { None } else { Some(wait) };
        tokio::time::sleep(wait).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_sweeps_back_off_to_the_cap_and_success_resets_to_the_interval() {
        let b = (RESIGNAL_BACKOFF_MIN, RESIGNAL_BACKOFF_MAX);
        let mut delay = None;
        for _ in 0..8 {
            delay = Some(next_delay(delay, false, RESIGNAL_INTERVAL, b));
        }
        assert_eq!(delay, Some(RESIGNAL_BACKOFF_MAX));
        assert_eq!(
            next_delay(delay, true, RESIGNAL_INTERVAL, b),
            RESIGNAL_INTERVAL
        );
    }
}
