//! Retention sweep: deletes execution tokens and room-chain scopes expired more than
//! [`TOKEN_RETENTION`] ago, and moves approvals left pending past expiry to `expired`.
//!
//! Execution tokens are verified statelessly (signature and `exp`), so a stored row is never read
//! back; a room-chain scope past retention reads the same as no scope (neither lifts an ASK).
//! Runs once at startup, then every [`SWEEP_INTERVAL`]; each run changes at most
//! [`SWEEP_BATCH`] rows per kind, and the next run picks up the rest.

use tokio::time::MissedTickBehavior;

use crate::config::{SWEEP_BATCH, SWEEP_INTERVAL, SWEEP_USER_BATCH, TOKEN_RETENTION};
use crate::store::{Store, SweepCounts};

/// What is left of the per-run batch after `done`.
fn remaining(done: SweepCounts) -> SweepCounts {
    SweepCounts {
        tokens: SWEEP_BATCH.saturating_sub(done.tokens),
        room_chain: SWEEP_BATCH.saturating_sub(done.room_chain),
        approvals: SWEEP_BATCH.saturating_sub(done.approvals),
    }
}

/// Runs one sweep over every user with something to sweep, each in its own tenant transaction.
/// Returns the rows changed per kind.
pub async fn sweep_once(store: &Store) -> Result<SweepCounts, sqlx::Error> {
    let users = store.sweep_users(TOKEN_RETENTION, SWEEP_USER_BATCH).await?;
    let mut done = SweepCounts::default();
    for user in &users {
        let budget = remaining(done);
        if budget == SweepCounts::default() {
            break;
        }
        done.add(store.sweep_user(user, TOKEN_RETENTION, budget).await?);
    }
    Ok(done)
}

/// Runs [`sweep_once`] at once, then every [`SWEEP_INTERVAL`], forever. A failed sweep is logged
/// and retried on the next tick.
pub async fn run_sweep_loop(store: Store) {
    let mut ticker = tokio::time::interval(SWEEP_INTERVAL);
    ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        // The first tick completes at once: the startup sweep.
        ticker.tick().await;
        match sweep_once(&store).await {
            Ok(c) => tracing::info!(
                tokens_deleted = c.tokens,
                room_chain_deleted = c.room_chain,
                approvals_expired = c.approvals,
                "retention sweep"
            ),
            Err(e) => tracing::warn!(error = %e, "retention sweep failed; will retry"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_budget_shrinks_per_kind_and_stops_at_zero() {
        let done = SweepCounts {
            tokens: SWEEP_BATCH,
            room_chain: 1,
            approvals: SWEEP_BATCH + 1,
        };
        let left = remaining(done);
        assert_eq!(left.tokens, 0);
        assert_eq!(left.room_chain, SWEEP_BATCH - 1);
        assert_eq!(left.approvals, 0);
        assert_eq!(remaining(SweepCounts::default()).tokens, SWEEP_BATCH);
    }
}
