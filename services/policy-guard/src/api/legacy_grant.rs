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

/// Counters and rate-limit window of the alert; one per process ([`PROCESS`]), a fresh one per test.
struct AlertState {
    decisions: AtomicU64,
    /// Counter value at the last alert record, to report how many were suppressed since.
    logged_total: AtomicU64,
    /// Second (on the process's monotonic clock) of the last alert record; 0 means none yet.
    last_alert_secs: AtomicU64,
}

impl AlertState {
    const fn new() -> Self {
        Self {
            decisions: AtomicU64::new(0),
            logged_total: AtomicU64::new(0),
            last_alert_secs: AtomicU64::new(0),
        }
    }
}

static PROCESS: AlertState = AlertState::new();
/// Start of the monotonic clock the rate limit reads, so a wall-clock step cannot mute alerts.
static CLOCK_START: OnceLock<Instant> = OnceLock::new();
/// Longest `tool_ref` copied into a log record; the caller chooses the text.
const MAX_LOGGED_TOOL_REF: usize = 128;

/// Decisions since the process started that were made against a non-deny grant without an action
/// list.
#[must_use]
pub fn null_action_decisions() -> u64 {
    PROCESS.decisions.load(Ordering::Relaxed)
}

/// Counts one decision about `tool_ref` of `agent_id` if `grant` is a legacy grant that covers no
/// action, and raises the rate-limited alert. A deny grant never reaches the action check, so it is
/// not counted.
pub(super) fn note(grant: Option<&Grant>, agent_id: &str, tool_ref: &str) {
    note_in(&PROCESS, monotonic_secs, grant, agent_id, tool_ref);
}

fn note_in(
    state: &AlertState,
    now: impl FnOnce() -> u64,
    grant: Option<&Grant>,
    agent_id: &str,
    tool_ref: &str,
) {
    let Some(g) = grant else { return };
    if g.actions.is_some() || g.mode == GrantMode::Deny {
        return;
    }
    let total = state.decisions.fetch_add(1, Ordering::Relaxed) + 1;
    let tool_ref = truncated(tool_ref, MAX_LOGGED_TOOL_REF);
    let Some(suppressed) = alert_due(&state.last_alert_secs, &state.logged_total, total, now())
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

    /// Appends to the current thread's buffer, so parallel tests never see each other's logs.
    #[derive(Clone, Copy)]
    struct ThreadLog;

    thread_local! {
        static LOG: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
    }

    impl std::io::Write for ThreadLog {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            LOG.with(|l| l.borrow_mut().extend_from_slice(buf));
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for ThreadLog {
        type Writer = ThreadLog;
        fn make_writer(&'a self) -> ThreadLog {
            *self
        }
    }

    /// Runs `f` and returns the log records it wrote, parsed. One process-wide JSON subscriber
    /// (the format `service_kit::init_tracing` installs, at TRACE) is installed once: a per-test
    /// `with_default` loses events to callsite-interest caching when another test thread reaches
    /// the same callsite without a subscriber (the other tests call `note` too).
    fn records(f: impl FnOnce()) -> Vec<serde_json::Value> {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            let sub = tracing_subscriber::fmt()
                .json()
                .with_writer(ThreadLog)
                .with_max_level(tracing::Level::TRACE)
                .finish();
            tracing::subscriber::set_global_default(sub).expect("no other global subscriber");
        });
        LOG.with(|l| l.borrow_mut().clear());
        f();
        let text = LOG.with(|l| String::from_utf8(std::mem::take(&mut *l.borrow_mut())).unwrap());
        text.lines()
            .map(|l| serde_json::from_str(l).expect("one JSON object per line"))
            .collect()
    }

    #[test]
    fn the_alert_record_has_the_fields_a_log_rule_matches_on() {
        let state = AlertState::new();
        let g = grant(GrantMode::Allow, None);
        let long_ref = format!("files@1:{}", "x".repeat(300));
        let logs = records(|| {
            note_in(&state, || 1_000, Some(&g), "agent-1", &long_ref);
            // Same window, then a deny grant and a grant with a list: no further record.
            note_in(&state, || 1_001, Some(&g), "agent-2", "files@1:read");
            note_in(
                &state,
                || unreachable!("a deny grant must not read the clock"),
                Some(&grant(GrantMode::Deny, None)),
                "agent-3",
                "t@1:x",
            );
            note_in(
                &state,
                || unreachable!("a grant with a list must not read the clock"),
                Some(&grant(GrantMode::Allow, Some(vec![]))),
                "a",
                "t@1:x",
            );
        });
        let alerts: Vec<_> = logs
            .iter()
            .filter(|r| r["fields"]["alert"] == true)
            .collect();
        assert_eq!(alerts.len(), 1, "one alert in the window: {logs:?}");
        let a = alerts[0];
        assert_eq!(a["level"], "WARN");
        assert_eq!(a["fields"]["event"], ALERT_EVENT);
        assert_eq!(a["fields"]["agent_id"], "agent-1");
        assert_eq!(a["fields"]["total"], 1);
        assert_eq!(a["fields"]["suppressed"], 0);
        assert_eq!(
            a["fields"]["tool_ref"].as_str().unwrap().len(),
            MAX_LOGGED_TOOL_REF
        );
        assert_eq!(state.decisions.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn the_next_window_alerts_again_and_reports_the_suppressed_decisions() {
        let state = AlertState::new();
        let g = grant(GrantMode::Approve, None);
        let logs = records(|| {
            for t in [1_000, 1_010, 1_020] {
                note_in(&state, || t, Some(&g), "agent-1", "files@1:read");
            }
            note_in(
                &state,
                || 1_000 + ALERT_INTERVAL_SECS,
                Some(&g),
                "agent-4",
                "files@1:read",
            );
        });
        let alerts: Vec<_> = logs
            .iter()
            .filter(|r| r["fields"]["alert"] == true)
            .collect();
        assert_eq!(alerts.len(), 2, "{logs:?}");
        assert_eq!(alerts[1]["fields"]["agent_id"], "agent-4");
        assert_eq!(alerts[1]["fields"]["total"], 4);
        assert_eq!(alerts[1]["fields"]["suppressed"], 2);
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
