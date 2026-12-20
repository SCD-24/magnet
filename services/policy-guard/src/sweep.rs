use tokio::time::MissedTickBehavior;

use crate::config::{SWEEP_BATCH, SWEEP_INTERVAL, SWEEP_USER_BATCH, TOKEN_RETENTION};
use crate::store::{Store, SweepCounts};

fn remaining(done: SweepCounts) -> SweepCounts {
    SweepCounts {
        tokens: SWEEP_BATCH.saturating_sub(done.tokens),
        room_chain: SWEEP_BATCH.saturating_sub(done.room_chain),
        approvals: SWEEP_BATCH.saturating_sub(done.approvals),
    }
}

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

pub async fn run_sweep_loop(store: Store) {
    let mut ticker = tokio::time::interval(SWEEP_INTERVAL);
    ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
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
