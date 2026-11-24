//! Counting the decisions that met a legacy grant (#804 I1, #830): a grant whose `actions` list is
//! NULL covers no action of its tool (fail-closed since #830). The count shows how often a NULL
//! grant still blocks an action, so a missed backfill is visible instead of silent.
//!
//! Each such decision blocks a user's tool, so it is an operational alert (#837): a `warn!` record
//! with `alert = true` and `event = "policy.grant_actions_null"`, the same shape the other services'
//! alert logs have. A log pipeline alerts on that event. It is rate limited to one record per
//! [`ALERT_INTERVAL_SECS`] per process, so a looping agent cannot flood the log; the record carries
//! the running total and how many decisions were not logged since the last record.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::Instant;

use crate::eval::{Grant, GrantMode};

/// Name of the alert log record, for log-based alert rules.
pub const ALERT_EVENT: &str = "policy.grant_actions_null";
/// At most one alert record per this many seconds per process.
pub const ALERT_INTERVAL_SECS: u64 = 60;

static NULL_ACTION_DECISIONS: AtomicU64 = AtomicU64::new(0);
/// Counter value at the last alert record, to report how many were suppressed since.
static LOGGED_TOTAL: AtomicU64 = AtomicU64::new(0);
/// Second (on the process's monotonic clock) of the last alert record; 0 means none yet.
static LAST_ALERT_SECS: AtomicU64 = AtomicU64::new(0);
/// Start of the monotonic clock the rate limit reads, so a wall-clock step cannot mute alerts.
static CLOCK_START: OnceLock<Instant> = OnceLock::new();
/// Longest `tool_ref` copied into a log record; the caller chooses the text.
const MAX_LOGGED_TOOL_REF: usize = 128;

/// Decisions since the process started that were made against a non-deny grant without an action
/// list.
#[must_use]
pub fn null_action_decisions() -> u64 {
    NULL_ACTION_DECISIONS.load(Ordering::Relaxed)
}

/// Counts one decision about `tool_ref` of `agent_id` if `grant` is a legacy grant that covers no
/// action, and raises the rate-limited alert. A deny grant never reaches the action check, so it is
/// not counted.
pub(super) fn note(grant: Option<&Grant>, agent_id: &str, tool_ref: &str) {
    let Some(g) = grant else { return };
    if g.actions.is_some() || g.mode == GrantMode::Deny {
        return;
    }
    let total = NULL_ACTION_DECISIONS.fetch_add(1, Ordering::Relaxed) + 1;
    let tool_ref = truncated(tool_ref, MAX_LOGGED_TOOL_REF);
    let Some(suppressed) = alert_due(&LAST_ALERT_SECS, &LOGGED_TOTAL, total, monotonic_secs())
    else {
        tracing::debug!(
            agent_id,
            tool_ref,
            total,
            "grant_actions_null (alert rate limited)"
        );
        return;
    };
    tracing::warn!(
        alert = true,
        event = ALERT_EVENT,
        agent_id,
        tool_ref,
        total,
        suppressed,
        "grant_actions_null: legacy grant without an action list covers no action; run infra/policy-upgrade/check-null-grant-actions.sql"
    );
}

/// Whether an alert record is due at `now` (seconds on the monotonic clock). When it is, claims the slot and returns
/// how many counted decisions were not logged since the last record. Lock-free: of two callers in
/// the same window exactly one wins the compare-exchange.
fn alert_due(last: &AtomicU64, logged: &AtomicU64, total: u64, now: u64) -> Option<u64> {
    let prev = last.load(Ordering::Relaxed);
    if prev != 0 && now < prev.saturating_add(ALERT_INTERVAL_SECS) {
        return None;
    }
    last.compare_exchange(prev, now.max(1), Ordering::Relaxed, Ordering::Relaxed)
        .ok()?;
    let before = logged.swap(total, Ordering::Relaxed);
    Some(total.saturating_sub(before).saturating_sub(1))
}

fn monotonic_secs() -> u64 {
    CLOCK_START.get_or_init(Instant::now).elapsed().as_secs()
}

/// The longest prefix of `s` of at most `max` bytes that ends on a char boundary.
fn truncated(s: &str, max: usize) -> &str {
    let mut end = s.len().min(max);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(mode: GrantMode, actions: Option<Vec<String>>) -> Grant {
        Grant {
            mode,
            limits: serde_json::Value::Null,
            actions,
        }
    }

    #[test]
    fn only_a_non_deny_grant_without_an_action_list_counts() {
        let before = null_action_decisions();
        note(None, "A", "t@1:x");
        note(Some(&grant(GrantMode::Allow, Some(vec![]))), "A", "t@1:x");
        note(Some(&grant(GrantMode::Deny, None)), "A", "t@1:x");
        assert_eq!(null_action_decisions(), before);
        note(Some(&grant(GrantMode::Allow, None)), "A", "t@1:x");
        note(Some(&grant(GrantMode::Approve, None)), "A", "t@1:x");
        assert!(null_action_decisions() >= before + 2);
    }

    #[test]
    fn the_first_decision_alerts_then_one_per_interval_with_the_suppressed_count() {
        let (last, logged) = (AtomicU64::new(0), AtomicU64::new(0));
        let t0 = 1_000;
        assert_eq!(alert_due(&last, &logged, 1, t0), Some(0));
        assert_eq!(alert_due(&last, &logged, 2, t0), None);
        assert_eq!(
            alert_due(&last, &logged, 3, t0 + ALERT_INTERVAL_SECS - 1),
            None
        );
        assert_eq!(
            alert_due(&last, &logged, 4, t0 + ALERT_INTERVAL_SECS),
            Some(2)
        );
        assert_eq!(alert_due(&last, &logged, 5, t0 + ALERT_INTERVAL_SECS), None);
    }

    #[test]
    fn a_logged_tool_ref_is_capped_on_a_char_boundary() {
        assert_eq!(truncated("t@1:x", 128), "t@1:x");
        assert_eq!(truncated(&"a".repeat(200), 128).len(), 128);
        let s = format!("{}é", "a".repeat(127));
        assert_eq!(truncated(&s, 128), "a".repeat(127));
    }

    #[test]
    fn a_clock_at_zero_still_starts_the_window() {
        let (last, logged) = (AtomicU64::new(0), AtomicU64::new(0));
        assert_eq!(alert_due(&last, &logged, 1, 0), Some(0));
        assert_eq!(alert_due(&last, &logged, 2, 0), None);
    }
}
