//! The idle loop's automatic renewal of a keep-awake check (`PROGRAM_KEEP_AWAKE_AUTO_RENEW_MAX`): a
//! due check whose program's log file changed since the sweep last looked is renewed by the
//! minutes the agent last chose instead of asking the agent, up to the cap in a row. Only log
//! metadata is compared, and any doubt asks the agent as before.

use std::sync::Arc;

use computer_runtime::clock::Clock;
use computer_runtime::config::{IdleTimers, KeepAwakeLimits};
use computer_runtime::desktop::ProgramLogMark;
use computer_runtime::keep_awake::{KeepAwakeRow, KeepAwakeStore, MemKeepAwake};
use computer_runtime::machine::VmState;
use serde_json::json;

use crate::common::actions::{run_tool, Env};
use crate::common::{Fixture, AGENT};
use crate::keep_awake_actions::keep_awake_env_with;

const START: &str = "computer@1:start_program";
const KEEP: &str = "computer@1:keep_program_awake";
const MINUTES: i64 = 30;
const SECS_PER_MINUTE: i64 = 60;
const CAP: i64 = 3;
const TIMERS: IdleTimers = IdleTimers {
    pause_after: 600,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};

fn limits(auto_renew_max: i64) -> KeepAwakeLimits {
    KeepAwakeLimits {
        auto_renew_max,
        ..KeepAwakeLimits::default()
    }
}

fn mark(size: i64) -> ProgramLogMark {
    ProgramLogMark {
        size,
        mtime_ns: 1_000 + size,
    }
}

/// An env in which `AGENT` started `web` with [`MINUTES`], whose log reads as `mark(1)`, and the
/// first sweep (before the check is due) has taken that baseline.
async fn watched(cap: i64) -> (Env<Fixture>, Arc<MemKeepAwake>, i64) {
    let (e, rows) = keep_awake_env_with(limits(cap));
    let args = json!({ "name": "web", "command": "tail -f x", "keep_awake_minutes": MINUTES });
    run_tool(&e, START, args).await.unwrap();
    let check_at = e.f.clock.now_secs() + MINUTES * SECS_PER_MINUTE;
    log_reads(&e, Some(mark(1)));
    tick(&e).await;
    (e, rows, check_at)
}

fn vm_id(e: &Env<Fixture>) -> String {
    e.f.store.rows()[0].id.clone()
}

fn log_reads(e: &Env<Fixture>, mark: Option<ProgramLogMark>) {
    e.desktops.set_log_mark(&vm_id(e), AGENT, "web", mark);
}

async fn tick(e: &Env<Fixture>) -> usize {
    e.lifecycle.idle_tick(&TIMERS).await
}

fn advance_to(e: &Env<Fixture>, at: i64) {
    e.f.clock.advance(at - e.f.clock.now_secs());
}

fn row_of(rows: &MemKeepAwake) -> KeepAwakeRow {
    let all = rows.rows();
    assert_eq!(all.len(), 1, "{all:?}");
    all[0].clone()
}

/// How many renewal events were appended.
fn renewal_events(rows: &MemKeepAwake) -> i64 {
    i64::try_from(rows.renewals().len()).unwrap()
}

fn marks_asked(e: &Env<Fixture>) -> usize {
    let calls = e.desktops.calls();
    calls.iter().filter(|c| c.op == "program_log_marks").count()
}

#[tokio::test]
async fn the_first_sweep_takes_the_baseline_and_changes_nothing_else() {
    let (e, rows, check_at) = watched(CAP).await;
    let row = row_of(&rows);
    assert_eq!(row.log_mark, Some(mark(1)));
    assert_eq!(
        (row.check_at, row.notified_at, row.auto_renewals),
        (check_at, 0, 0)
    );
    assert_eq!(row.minutes, Some(MINUTES));
    assert_eq!(rows.events(), []);
    assert_eq!(marks_asked(&e), 1);
}

#[tokio::test]
async fn a_due_check_whose_log_grew_is_renewed_by_the_stored_minutes_and_asks_nobody() {
    let (e, rows, check_at) = watched(CAP).await;
    advance_to(&e, check_at);
    log_reads(&e, Some(mark(2)));
    tick(&e).await;
    let row = row_of(&rows);
    let renewed = check_at + MINUTES * SECS_PER_MINUTE;
    assert_eq!(
        (row.check_at, row.notified_at, row.auto_renewals),
        (renewed, 0, 1)
    );
    assert_eq!(row.log_mark, Some(mark(2)), "the new baseline");
    assert_eq!(rows.events(), [], "no check-in event, so no task");
    let renewals: Vec<_> = (rows.renewals().into_iter())
        .map(|(before, to)| (before.check_at, to))
        .collect();
    assert_eq!(renewals, [(check_at, renewed)], "one audit event");
    assert_eq!(e.f.store.rows()[0].state, VmState::Running, "still held");
}

#[tokio::test]
async fn a_due_check_whose_log_is_unchanged_asks_exactly_once_as_before() {
    let (e, rows, check_at) = watched(CAP).await;
    advance_to(&e, check_at);
    tick(&e).await;
    tick(&e).await;
    let row = row_of(&rows);
    assert_eq!(
        (row.check_at, row.notified_at, row.auto_renewals),
        (check_at, check_at, 0)
    );
    assert_eq!(rows.events().len(), 1);
}

#[tokio::test]
async fn the_cap_forces_a_real_check_even_though_the_log_keeps_growing() {
    let (e, rows, check_at) = watched(CAP).await;
    let mut due = check_at;
    for n in 1..=CAP {
        advance_to(&e, due);
        log_reads(&e, Some(mark(1 + n)));
        tick(&e).await;
        due += MINUTES * SECS_PER_MINUTE;
        let row = row_of(&rows);
        assert_eq!((row.check_at, row.auto_renewals), (due, n), "renewal {n}");
        assert_eq!(renewal_events(&rows), n, "one event per renewal");
    }
    assert_eq!(rows.events(), []);
    advance_to(&e, due);
    log_reads(&e, Some(mark(10)));
    tick(&e).await;
    let row = row_of(&rows);
    assert_eq!(
        (row.check_at, row.notified_at, row.auto_renewals),
        (due, due, CAP)
    );
    assert_eq!(rows.events().len(), 1, "the 4th due check asks the agent");
    assert_eq!(renewal_events(&rows), CAP, "the ask is not a renewal");
}

#[tokio::test]
async fn keeping_awake_resets_the_count_takes_the_minutes_and_leaves_no_baseline() {
    let (e, rows, check_at) = watched(CAP).await;
    advance_to(&e, check_at);
    log_reads(&e, Some(mark(2)));
    tick(&e).await;
    assert_eq!(row_of(&rows).auto_renewals, 1);

    let kept = run_tool(&e, KEEP, json!({ "name": "web", "minutes": 2 * MINUTES }));
    kept.await.unwrap();
    let row = row_of(&rows);
    assert_eq!(row.minutes, Some(2 * MINUTES));
    assert_eq!(
        (row.auto_renewals, row.log_mark, row.notified_at),
        (0, None, 0)
    );

    // Due again with the log grown: the sweep only takes the baseline, and asks.
    advance_to(&e, row.check_at);
    log_reads(&e, Some(mark(3)));
    tick(&e).await;
    let row = row_of(&rows);
    assert_eq!(row.log_mark, Some(mark(3)));
    assert_eq!((row.auto_renewals, row.notified_at), (0, row.check_at));
    assert_eq!(rows.events().len(), 1);
}

#[tokio::test]
async fn a_row_without_a_baseline_at_its_due_time_gets_one_and_asks() {
    let (e, rows) = keep_awake_env_with(limits(CAP));
    let args = json!({ "name": "web", "command": "tail -f x", "keep_awake_minutes": MINUTES });
    run_tool(&e, START, args).await.unwrap();
    let check_at = e.f.clock.now_secs() + MINUTES * SECS_PER_MINUTE;
    advance_to(&e, check_at);
    log_reads(&e, Some(mark(5)));
    tick(&e).await;
    let row = row_of(&rows);
    assert_eq!(row.log_mark, Some(mark(5)));
    assert_eq!(
        (row.check_at, row.notified_at, row.auto_renewals),
        (check_at, check_at, 0)
    );
    assert_eq!(rows.events().len(), 1);
}

#[tokio::test]
async fn an_unreadable_missing_or_symlinked_log_and_a_silent_daemon_ask_and_never_renew() {
    // A missing log, a symlink and an unreadable file all read as no mark at all.
    let (e, rows, check_at) = watched(CAP).await;
    advance_to(&e, check_at);
    log_reads(&e, None);
    tick(&e).await;
    let row = row_of(&rows);
    assert_eq!(
        (row.check_at, row.auto_renewals, row.log_mark),
        (check_at, 0, Some(mark(1)))
    );
    assert_eq!(rows.events().len(), 1);

    // The daemon failing the call.
    let (e, rows, check_at) = watched(CAP).await;
    advance_to(&e, check_at);
    log_reads(&e, Some(mark(9)));
    e.desktops.fail_on("program_log_marks");
    tick(&e).await;
    let row = row_of(&rows);
    assert_eq!((row.check_at, row.auto_renewals), (check_at, 0));
    assert_eq!(rows.events().len(), 1);
}

#[tokio::test]
async fn a_row_without_stored_minutes_is_never_renewed() {
    let (e, rows, check_at) = watched(CAP).await;
    let legacy = KeepAwakeRow {
        minutes: None,
        ..row_of(&rows)
    };
    rows.put_keep_awake(&legacy).await.unwrap();
    advance_to(&e, check_at);
    log_reads(&e, Some(mark(2)));
    tick(&e).await;
    let row = row_of(&rows);
    assert_eq!((row.check_at, row.auto_renewals), (check_at, 0));
    assert_eq!(rows.events().len(), 1);
}

#[tokio::test]
async fn a_busy_owner_or_a_stop_due_owner_is_neither_renewed_nor_asked() {
    let (e, rows, check_at) = watched(CAP).await;
    advance_to(&e, check_at);
    log_reads(&e, Some(mark(2)));
    e.programs.set_unfinished(AGENT, true);
    tick(&e).await;
    let row = row_of(&rows);
    assert_eq!(
        (row.check_at, row.auto_renewals, row.notified_at),
        (check_at, 0, 0)
    );
    assert_eq!(rows.events(), []);

    e.programs.set_unfinished(AGENT, false);
    e.programs.set_should_stop(AGENT, true);
    e.desktops.fail_on("stop_programs");
    tick(&e).await;
    let row = row_of(&rows);
    assert_eq!(
        (row.check_at, row.auto_renewals, row.notified_at),
        (check_at, 0, 0)
    );
    assert_eq!(rows.events(), []);
}

#[tokio::test]
async fn with_the_cap_at_zero_the_daemon_is_never_asked_and_every_due_check_asks() {
    let (e, rows, check_at) = watched(0).await;
    assert_eq!(marks_asked(&e), 0, "no baseline taken while it is off");
    assert_eq!(row_of(&rows).log_mark, None);
    advance_to(&e, check_at);
    log_reads(&e, Some(mark(2)));
    tick(&e).await;
    let row = row_of(&rows);
    assert_eq!(
        (row.check_at, row.notified_at, row.auto_renewals),
        (check_at, check_at, 0)
    );
    assert_eq!(rows.events().len(), 1);
    assert_eq!(marks_asked(&e), 0);
}

#[tokio::test]
async fn the_total_minutes_of_renewals_in_a_row_are_bounded_even_below_the_count_cap() {
    // 600 minutes a time, a budget of 1_440: two renewals fit (1_200), a third (1_800) asks.
    let budget = KeepAwakeLimits {
        auto_renew_total_minutes: 1_440,
        ..limits(10)
    };
    let (e, rows) = keep_awake_env_with(budget);
    let args = json!({ "name": "web", "command": "tail -f x", "keep_awake_minutes": 600 });
    run_tool(&e, START, args).await.unwrap();
    let mut due = e.f.clock.now_secs() + 600 * SECS_PER_MINUTE;
    log_reads(&e, Some(mark(1)));
    tick(&e).await;
    for n in 1..=2 {
        advance_to(&e, due);
        log_reads(&e, Some(mark(1 + n)));
        tick(&e).await;
        due += 600 * SECS_PER_MINUTE;
        let row = row_of(&rows);
        assert_eq!((row.check_at, row.auto_renewals), (due, n), "renewal {n}");
    }
    advance_to(&e, due);
    log_reads(&e, Some(mark(9)));
    tick(&e).await;
    let row = row_of(&rows);
    assert_eq!(
        (row.check_at, row.notified_at, row.auto_renewals),
        (due, due, 2),
        "the budget is spent: the agent is asked"
    );
    assert_eq!(rows.events().len(), 1);
}

#[tokio::test]
async fn a_renewal_always_stays_within_the_configured_minutes() {
    for (stored, allowed) in [(5_000, 1_440), (1, 10)] {
        let (e, rows, check_at) = watched(CAP).await;
        let odd = KeepAwakeRow {
            minutes: Some(stored),
            ..row_of(&rows)
        };
        rows.put_keep_awake(&odd).await.unwrap();
        advance_to(&e, check_at);
        log_reads(&e, Some(mark(2)));
        tick(&e).await;
        let row = row_of(&rows);
        assert_eq!(
            row.check_at,
            check_at + allowed * SECS_PER_MINUTE,
            "{stored}"
        );
        assert_eq!(row.minutes, Some(stored), "the choice itself is kept");
    }
}

#[tokio::test]
async fn a_renewal_the_store_refuses_asks_the_agent() {
    let (e, rows, check_at) = watched(CAP).await;
    advance_to(&e, check_at);
    log_reads(&e, Some(mark(2)));
    rows.fail_writes(true);
    tick(&e).await;
    rows.fail_writes(false);
    let row = row_of(&rows);
    assert_eq!((row.check_at, row.auto_renewals), (check_at, 0));
    assert_eq!(rows.events().len(), 1, "asked instead, once");
    tick(&e).await;
    assert_eq!(rows.events().len(), 1);
}
