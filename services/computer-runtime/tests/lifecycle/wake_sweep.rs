//! The idle loop's wakes: a timer fires at its deadline by the host clock even on a frozen VM and
//! never holds it; a program wake holds its VM and fires when the program exits or its deadline
//! passes; a queued or running task (or a failed lookup of it) defers a fire, and each held due
//! wake is logged once per scan; a cold boot only marks program wakes, which a later scan fires as
//! `vm_restarted` under the same deferral; a Stop or the agent leaving drops wakes without an
//! event; a wake fires exactly once.

use std::cell::RefCell;
use std::io;
use std::sync::{Arc, Mutex, Once};

use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::machine::VmState;
use computer_runtime::memory::MemWakes;
use computer_runtime::programs::HoldingTask;
use computer_runtime::wake::{FiredReason, WakeKind};
use serde_json::json;
use tonic::Code;

use crate::common::actions::{start_web, Env, TASK};
use crate::common::{shared, Fixture, AGENT, USER};
use crate::wake_actions::{register, wake_env};

const TIMERS: IdleTimers = IdleTimers {
    pause_after: 600,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};
/// The minutes of every wake here: long after the idle timer runs out.
const MINUTES: i64 = 30;
const SECS_PER_MINUTE: i64 = 60;
const HOLDING_TASK: &str = "holding-task";
const HELD_MESSAGE: &str = "due wake held by a task";
/// A note no log line may carry.
const SECRET_NOTE: &str = "secret-note-text";
/// How far past its deadline the held wakes of the log test are first scanned.
const OVERDUE_SECS: i64 = 7;

async fn tick(e: &Env<Fixture>) -> usize {
    e.lifecycle.idle_tick(&TIMERS).await
}

fn advance_to(e: &Env<Fixture>, at: i64) {
    e.f.clock.advance(at - e.f.clock.now_secs());
}

fn state_of(e: &Env<Fixture>) -> VmState {
    e.f.store.rows()[0].state
}

/// Registers a wake of [`MINUTES`] (on `program` when given); its id and deadline.
async fn registered(e: &Env<Fixture>, program: Option<&str>) -> (String, i64) {
    let mut args = json!({ "note": "n", "timeout_minutes": MINUTES });
    if let Some(p) = program {
        args["program"] = json!(p);
    }
    let deadline = e.f.clock.now_secs() + MINUTES * SECS_PER_MINUTE;
    (register(e, args).await, deadline)
}

/// `(wake id, reason, fired_at)` of every fired wake.
fn fired(wakes: &MemWakes) -> Vec<(String, FiredReason, i64)> {
    let events = wakes.events().into_iter();
    events.map(|f| (f.wake.id, f.reason, f.fired_at)).collect()
}

/// An env with web running and a program wake on it.
async fn program_wake() -> (Env<Fixture>, Arc<MemWakes>, String, i64) {
    let (e, wakes) = wake_env();
    start_web(&e).await;
    let (id, deadline) = registered(&e, Some("web")).await;
    (e, wakes, id, deadline)
}

#[tokio::test]
async fn a_timer_fires_once_at_its_deadline_on_a_frozen_vm_and_never_holds_it() {
    let (e, wakes) = wake_env();
    let (id, deadline) = registered(&e, None).await;
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state_of(&e), VmState::Paused, "a timer holds nothing");
    advance_to(&e, deadline - 1);
    tick(&e).await;
    assert_eq!(fired(&wakes), []);
    advance_to(&e, deadline);
    tick(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [(id, FiredReason::Condition, deadline)]);
    assert_eq!(wakes.events()[0].wake.kind, WakeKind::Timer);
    assert_eq!(state_of(&e), VmState::Paused, "firing does not wake the VM");
}

#[tokio::test]
async fn a_program_wake_holds_its_vm_and_fires_when_the_program_exits() {
    let (e, wakes, id, _) = program_wake().await;
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(state_of(&e), VmState::Running, "held");
    e.desktops.exit_programs(AGENT);
    let now = e.f.clock.now_secs();
    assert_eq!(tick(&e).await, 1, "fired, then nothing holds");
    assert_eq!(fired(&wakes), [(id, FiredReason::Condition, now)]);
    assert_eq!(state_of(&e), VmState::Paused);
}

#[tokio::test]
async fn a_program_wake_times_out_at_its_deadline_and_holds_no_longer() {
    let (e, wakes, id, deadline) = program_wake().await;
    advance_to(&e, deadline - 1);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(fired(&wakes), []);
    advance_to(&e, deadline);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(fired(&wakes), [(id, FiredReason::Timeout, deadline)]);
    assert_eq!(state_of(&e), VmState::Paused);
}

/// Makes a task in `status` hold the agent's due wakes.
fn hold(e: &Env<Fixture>, status: &str) {
    let task = HoldingTask {
        task_id: HOLDING_TASK.into(),
        status: status.into(),
    };
    e.programs.set_holding_task(AGENT, Some(task));
}

/// An unfinished task awaiting approval, control or delegations holds no wake. The in-memory store
/// cannot express statuses (that SQL is covered by `tests/pg/programs.rs`): here such a task is
/// "unfinished, with no holding task".
#[tokio::test]
async fn an_unfinished_agent_with_no_holding_task_gets_its_due_wake() {
    let (e, wakes) = wake_env();
    let (id, deadline) = registered(&e, None).await;
    e.programs.set_unfinished(AGENT, true);
    advance_to(&e, deadline);
    tick(&e).await;
    assert_eq!(fired(&wakes), [(id, FiredReason::Condition, deadline)]);
}

#[tokio::test]
async fn a_queued_or_running_task_defers_the_fire_until_it_is_cleared() {
    let (e, wakes) = wake_env();
    let (id, deadline) = registered(&e, None).await;
    advance_to(&e, deadline);
    for status in ["queued", "running"] {
        hold(&e, status);
        tick(&e).await;
        assert_eq!(fired(&wakes), [], "held while {status}");
        e.f.clock.advance(1);
    }
    e.programs.set_holding_task(AGENT, None);
    let now = e.f.clock.now_secs();
    tick(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [(id, FiredReason::Condition, now)]);
}

#[tokio::test]
async fn a_failed_holding_task_lookup_defers_the_fire_until_it_recovers() {
    let (e, wakes) = wake_env();
    let (id, deadline) = registered(&e, None).await;
    e.programs.fail_facts(true);
    advance_to(&e, deadline);
    let logs = Captured::default();
    let guard = logs.capture();
    tick(&e).await;
    drop(guard);
    assert_eq!(fired(&wakes), []);
    let warned = logs.lines_with("wake holding task unreadable");
    assert_eq!(warned.len(), 1, "{warned:?}");
    assert!(warned[0].contains(" WARN "), "{warned:?}");
    e.programs.fail_facts(false);
    tick(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [(id, FiredReason::Condition, deadline)]);
}

/// Collects what the test subscriber writes on the thread that holds a capture.
#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

thread_local! {
    /// The capture open on this thread, if any.
    static CURRENT: RefCell<Option<Captured>> = const { RefCell::new(None) };
}

/// Writes into this thread's open capture, and drops everything when none is open.
struct ThreadLines;

impl io::Write for ThreadLines {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        CURRENT.with(|c| {
            if let Some(lines) = c.borrow().as_ref() {
                lines.0.lock().unwrap().extend_from_slice(buf);
            }
        });
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Ends the capture of its thread when dropped.
struct CaptureGuard;

impl Drop for CaptureGuard {
    fn drop(&mut self) {
        CURRENT.with(|c| *c.borrow_mut() = None);
    }
}

/// Installs the one process-wide test subscriber, once. A per-test `set_default` is not
/// parallel-safe: tests on other threads race on the callsite interest cache and a log line of
/// this test can be dropped (`tests/shared/agent_delete.rs` has the same fix). The global
/// subscriber is the same for every thread, and each thread keeps its own lines in [`CURRENT`] (a
/// `#[tokio::test]` runs on its own thread).
fn install_subscriber() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let sub = tracing_subscriber::fmt()
            .with_writer(|| ThreadLines)
            .with_ansi(false)
            .with_max_level(tracing::Level::INFO)
            .finish();
        tracing::subscriber::set_global_default(sub).expect("no other global subscriber");
    });
}

impl Captured {
    /// Starts capturing what this thread logs, until the returned guard is dropped.
    fn capture(&self) -> CaptureGuard {
        install_subscriber();
        CURRENT.with(|c| *c.borrow_mut() = Some(self.clone()));
        CaptureGuard
    }

    fn lines_with(&self, part: &str) -> Vec<String> {
        let text = String::from_utf8(self.0.lock().unwrap().clone()).unwrap();
        assert!(!text.contains(SECRET_NOTE), "{text}");
        let matching = text.lines().filter(|l| l.contains(part));
        matching.map(str::to_owned).collect()
    }
}

/// Asserts `logs` holds exactly `count` held-wake lines for wake `id`, all at info and ending in
/// exactly these fields.
fn assert_held_lines(logs: &Captured, id: &str, overdue_secs: i64, count: usize) {
    let want = format!(
        "{HELD_MESSAGE} wake_id={id} agent_id={AGENT} overdue_secs={overdue_secs} \
         holding_task_id={HOLDING_TASK} holding_task_status=running"
    );
    let lines = logs.lines_with(&want);
    assert_eq!(lines.len(), count, "{want}: {:?}", logs.lines_with(""));
    let exact = |l: &String| l.contains(" INFO ") && l.ends_with(&want);
    assert!(lines.iter().all(exact), "{lines:?}");
}

#[tokio::test]
async fn each_held_due_wake_is_logged_once_per_scan_without_its_note() {
    let (e, wakes) = wake_env();
    let args = json!({ "note": SECRET_NOTE, "timeout_minutes": MINUTES });
    let due = [register(&e, args.clone()).await, register(&e, args).await];
    let deadline = e.f.clock.now_secs() + MINUTES * SECS_PER_MINUTE;
    let later = json!({ "note": SECRET_NOTE, "timeout_minutes": MINUTES + 1 });
    register(&e, later).await;
    hold(&e, "running");
    advance_to(&e, deadline + OVERDUE_SECS);
    let logs = Captured::default();
    let _guard = logs.capture();
    tick(&e).await;
    for id in &due {
        assert_held_lines(&logs, id, OVERDUE_SECS, 1);
    }
    assert_eq!(logs.lines_with(HELD_MESSAGE).len(), due.len());
    tick(&e).await;
    for id in &due {
        assert_held_lines(&logs, id, OVERDUE_SECS, 2);
    }
    assert_eq!(logs.lines_with(HELD_MESSAGE).len(), 2 * due.len());
    assert_eq!(fired(&wakes), []);
}

#[tokio::test]
async fn a_held_wake_marked_by_a_cold_boot_is_logged_as_not_overdue() {
    let (e, _, id, _) = program_wake().await;
    hold(&e, "running");
    cold_boot(&e).await;
    let logs = Captured::default();
    let _guard = logs.capture();
    tick(&e).await;
    assert_held_lines(&logs, &id, 0, 1);
}

/// Cold-boots the VM by a reset.
async fn cold_boot(e: &Env<Fixture>) {
    e.lifecycle.reset(&shared(USER)).await.unwrap();
}

#[tokio::test]
async fn a_cold_boot_marks_program_wakes_the_next_scan_fires_as_vm_restarted_and_keeps_timers() {
    let (e, wakes, program, _) = program_wake().await;
    let (timer, timer_deadline) = registered(&e, None).await;
    cold_boot(&e).await;
    assert_eq!(fired(&wakes), [], "a cold boot fires nothing itself");
    let now = e.f.clock.now_secs();
    tick(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [(program, FiredReason::VmRestarted, now)]);
    let pending = e.lifecycle.list_wakes(USER, None).await.unwrap();
    assert_eq!(pending.iter().map(|w| &w.id).collect::<Vec<_>>(), [&timer]);
    advance_to(&e, timer_deadline);
    tick(&e).await;
    let timer_fire = (timer, FiredReason::Condition, timer_deadline);
    assert_eq!(fired(&wakes)[1..], [timer_fire]);
}

#[tokio::test]
async fn a_cold_boot_during_a_holding_task_fires_vm_restarted_only_once_it_is_cleared() {
    let (e, wakes, program, _) = program_wake().await;
    hold(&e, "running");
    cold_boot(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [], "deferred");
    e.programs.set_holding_task(AGENT, None);
    let now = e.f.clock.now_secs();
    tick(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [(program, FiredReason::VmRestarted, now)]);
}

#[tokio::test]
async fn a_cold_boot_after_a_stop_drops_the_program_wake_without_an_event() {
    let (e, wakes, _, _) = program_wake().await;
    wakes.set_task_cancelled(TASK, true);
    cold_boot(&e).await;
    let now = e.f.clock.now_secs();
    tick(&e).await;
    assert_eq!(fired(&wakes), []);
    let ended = wakes.wakes().remove(0).1;
    assert_eq!(ended, Some((now, "cancelled".to_owned())));
}

#[tokio::test]
async fn a_program_wake_marked_by_a_cold_boot_no_longer_holds_its_vm() {
    let (e, wakes, _, _) = program_wake().await;
    wakes.fail_events(true);
    cold_boot(&e).await;
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state_of(&e), VmState::Paused);
    let marked = wakes.wakes().remove(0);
    assert_eq!(marked.1, None, "still pending, its fire failed");
    assert!(marked.0.restarted_at > 0);
}

#[tokio::test]
async fn a_restart_counts_a_pending_program_wake_as_a_running_program() {
    let (e, wakes, _, _) = program_wake().await;
    e.desktops.exit_programs(AGENT);
    let refused = e.lifecycle.restart_to_apply(USER, AGENT, false).await;
    let refused = refused.unwrap_err();
    assert_eq!(
        (refused.code(), refused.message()),
        (Code::FailedPrecondition, "restart_programs_running")
    );
    e.lifecycle
        .restart_to_apply(USER, AGENT, true)
        .await
        .unwrap();
    assert_eq!(fired(&wakes), [], "marked, not fired");
    tick(&e).await;
    assert_eq!(fired(&wakes)[0].1, FiredReason::VmRestarted);
}

#[tokio::test]
async fn a_stop_of_the_registering_task_drops_its_wakes_without_an_event() {
    let (e, wakes, _, deadline) = program_wake().await;
    wakes.set_task_cancelled(TASK, true);
    let now = e.f.clock.now_secs();
    tick(&e).await;
    let ended = wakes.wakes().remove(0).1;
    assert_eq!(ended, Some((now, "cancelled".to_owned())));
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 1, "a dropped wake holds nothing");
    advance_to(&e, deadline);
    tick(&e).await;
    assert_eq!(fired(&wakes), []);
}

#[tokio::test]
async fn an_agent_that_must_leave_loses_its_wakes_without_an_event() {
    let (e, wakes) = wake_env();
    let (_, deadline) = registered(&e, None).await;
    e.programs.set_should_stop(AGENT, true);
    tick(&e).await;
    assert_eq!(wakes.wakes().remove(0).1.unwrap().1, "cancelled");
    advance_to(&e, deadline);
    tick(&e).await;
    assert_eq!(fired(&wakes), []);
}

#[tokio::test]
async fn a_failed_fire_is_retried_by_the_next_scan_and_fires_once() {
    let (e, wakes) = wake_env();
    let (id, deadline) = registered(&e, None).await;
    wakes.fail_events(true);
    advance_to(&e, deadline);
    tick(&e).await;
    assert_eq!(fired(&wakes), []);
    wakes.fail_events(false);
    tick(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [(id, FiredReason::Condition, deadline)]);
}

#[tokio::test]
async fn an_unreadable_wake_store_holds_a_running_vm() {
    let (e, wakes, _, _) = program_wake().await;
    wakes.fail_reads(true);
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(state_of(&e), VmState::Running);
}

/// A task id whose ULID time is `secs` (epoch seconds), as `HoldingTask::created_at` reads it.
fn task_born_at(secs: i64) -> String {
    let ms = u64::try_from(secs).unwrap() * 1000;
    ulid::Ulid::from_parts(ms, 7).to_string()
}

fn hold_by(e: &Env<Fixture>, task_id: String, status: &str) {
    let task = HoldingTask {
        task_id,
        status: status.into(),
    };
    e.programs.set_holding_task(AGENT, Some(task));
}

#[tokio::test]
async fn the_listing_says_which_task_holds_a_due_wake_and_for_how_long() {
    let (e, _) = wake_env();
    let (id, deadline) = registered(&e, None).await;
    let task_at = deadline - 120;
    hold_by(&e, task_born_at(task_at), "running");
    advance_to(&e, deadline - 1);
    let before = e.lifecycle.list_wakes_held(USER, None).await.unwrap();
    assert_eq!(before[0].hold, None, "not due: nothing is held");
    advance_to(&e, deadline + 90);
    let listed = e.lifecycle.list_wakes_held(USER, None).await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].wake.id, id);
    let hold = listed[0].hold.as_ref().expect("due and held");
    assert_eq!(hold.task_id, task_born_at(task_at));
    assert_eq!(hold.task_status, "running");
    assert_eq!((hold.task_since, hold.held_secs), (task_at, 90));
}

#[tokio::test]
async fn the_listing_shows_a_due_wake_with_no_holding_task_as_plainly_due() {
    let (e, _) = wake_env();
    let (_, deadline) = registered(&e, None).await;
    advance_to(&e, deadline + 5);
    let listed = e.lifecycle.list_wakes_held(USER, None).await.unwrap();
    assert_eq!(listed[0].hold, None);
}

#[tokio::test]
async fn the_listing_leaves_the_hold_out_when_the_holding_task_cannot_be_read() {
    let (e, _) = wake_env();
    let (_, deadline) = registered(&e, None).await;
    hold(&e, "running");
    e.programs.fail_facts(true);
    advance_to(&e, deadline + 5);
    let listed = e.lifecycle.list_wakes_held(USER, None).await.unwrap();
    assert_eq!((listed.len(), &listed[0].hold), (1, &None));
}

#[tokio::test]
async fn the_listing_changes_nothing_a_held_wake_stays_pending() {
    let (e, wakes) = wake_env();
    let (_, deadline) = registered(&e, None).await;
    hold(&e, "queued");
    advance_to(&e, deadline + 10 * 3_600);
    e.lifecycle.list_wakes_held(USER, None).await.unwrap();
    tick(&e).await;
    assert_eq!(fired(&wakes), [], "no age fires or drops a held wake");
    assert_eq!(e.lifecycle.list_wakes(USER, None).await.unwrap().len(), 1);
}

const MAX_HOLD_SECS: i64 = 6 * 3_600;

#[tokio::test]
async fn a_wake_held_for_the_maximum_hold_age_is_flagged_stale_but_stays_pending() {
    let (e, wakes) = wake_env();
    let (id, deadline) = registered(&e, None).await;
    hold(&e, "running");
    let stale = |e: &Env<Fixture>| {
        let lifecycle = e.lifecycle.clone();
        async move {
            let listed = lifecycle.list_wakes_held(USER, None).await.unwrap();
            listed[0].hold.as_ref().map(|h| (h.held_secs, h.stale))
        }
    };
    advance_to(&e, deadline + MAX_HOLD_SECS - 1);
    assert_eq!(stale(&e).await, Some((MAX_HOLD_SECS - 1, false)));
    advance_to(&e, deadline + MAX_HOLD_SECS);
    assert_eq!(stale(&e).await, Some((MAX_HOLD_SECS, true)));
    tick(&e).await;
    assert_eq!(fired(&wakes), [], "a stale hold is a flag, not a fire");
    assert_eq!(e.lifecycle.list_wakes(USER, None).await.unwrap()[0].id, id);
}

#[tokio::test]
async fn a_wake_held_past_the_maximum_hold_age_is_logged_at_warn_without_its_note() {
    let (e, _) = wake_env();
    let args = json!({ "note": SECRET_NOTE, "timeout_minutes": MINUTES });
    let id = register(&e, args).await;
    let deadline = e.f.clock.now_secs() + MINUTES * SECS_PER_MINUTE;
    hold(&e, "running");
    let logs = Captured::default();
    let _guard = logs.capture();
    advance_to(&e, deadline + MAX_HOLD_SECS - 1);
    tick(&e).await;
    assert_eq!(logs.lines_with("held past the maximum hold age").len(), 0);
    assert_eq!(logs.lines_with(HELD_MESSAGE).len(), 1);
    advance_to(&e, deadline + MAX_HOLD_SECS);
    tick(&e).await;
    let warned = logs.lines_with("due wake held past the maximum hold age");
    assert_eq!(warned.len(), 1, "{warned:?}");
    assert!(warned[0].contains(" WARN "), "{warned:?}");
    let fields = [
        id.as_str(),
        "holding_task_id=holding-task",
        "max_hold_secs=21600",
    ];
    assert!(fields.iter().all(|f| warned[0].contains(f)), "{warned:?}");
    assert_eq!(
        logs.lines_with(HELD_MESSAGE).len(),
        1,
        "no info line for it any more"
    );
}
