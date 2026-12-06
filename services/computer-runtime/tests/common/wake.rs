//! The behaviour every `WakeStore` shares, run against the in-memory and the Postgres store.

use computer_runtime::config::WakeLimits;
use computer_runtime::store::VmRow;
use computer_runtime::wake::{FiredReason, Registered, WakeKind, WakeRow, WakeStore};

/// When the rows `behaves_as_a_wake_store` registers were registered.
pub const CREATED: i64 = 5_000;
/// When it ends rows.
pub const NOW: i64 = 5_010;
/// Caps small enough to reach: 2 pending per agent, 3 per user, 3 a window of 100 s.
pub const LIMITS: WakeLimits = WakeLimits {
    default_timeout_minutes: 60,
    max_timeout_minutes: 240,
    agent_pending: 2,
    user_pending: 3,
    agent_daily: 3,
    window_secs: 100,
    max_hold_secs: 1_000,
};

/// A fresh pending wake of `agent` on `vm` for `task`: a program wake on `web` when `program`,
/// else a timer, due at `deadline_at`, registered at [`CREATED`].
pub fn wake(vm: &VmRow, agent: &str, task: &str, program: bool, deadline_at: i64) -> WakeRow {
    WakeRow {
        id: ulid::Ulid::generate().to_string(),
        vm_id: vm.id.clone(),
        agent_id: agent.to_owned(),
        user_id: vm.user_id.clone(),
        task_id: task.to_owned(),
        kind: if program {
            WakeKind::Program
        } else {
            WakeKind::Timer
        },
        program_name: program.then(|| "web".to_owned()),
        note: "check the build".to_owned(),
        deadline_at,
        created_at: CREATED,
        restarted_at: 0,
    }
}

fn ids(rows: &[WakeRow]) -> Vec<String> {
    rows.iter().map(|r| r.id.clone()).collect()
}

/// Registers, caps, lists, cancels, fires once and marks on a restart on the RUNNING `vm`, as
/// agents `a` and `b` of its user with task `task`. Fires exactly twice (one `timeout`, one
/// `vm_restarted`), and leaves no wake of `vm` pending.
pub async fn behaves_as_a_wake_store(
    store: &dyn WakeStore,
    vm: &VmRow,
    (a, b): (&str, &str),
    task: &str,
) {
    let a_timer = wake(vm, a, task, false, CREATED + 300);
    let a_program = wake(vm, a, task, true, CREATED + 200);
    let b_timer = wake(vm, b, task, false, CREATED + 100);
    for row in [&a_timer, &a_program, &b_timer] {
        assert_eq!(
            store.register_wake(row, &LIMITS).await.unwrap(),
            Registered::Stored
        );
    }
    let (a_more, b_more) = (wake(vm, a, task, false, 1), wake(vm, b, task, false, 1));
    let full = store.register_wake(&a_more, &LIMITS).await.unwrap();
    assert_eq!(full, Registered::AgentPendingFull);
    let full = store.register_wake(&b_more, &LIMITS).await.unwrap();
    assert_eq!(full, Registered::UserPendingFull);

    let mine = store.pending_wakes(&vm.user_id, Some(a)).await.unwrap();
    assert_eq!(mine, [a_program.clone(), a_timer.clone()], "by deadline");
    let all = store.pending_wakes(&vm.user_id, None).await.unwrap();
    assert_eq!(
        ids(&all),
        ids(&[b_timer.clone(), a_program.clone(), a_timer.clone()])
    );
    assert_eq!(store.vm_pending_wakes(vm).await.unwrap(), all);

    cancels_only_its_own(store, vm, (a, b), &a_timer).await;
    caps_a_day_of_registrations(store, vm, a, task).await;
    fires_once(store, vm, &a_program, &a_timer).await;
    marks_program_wakes_on_a_restart(store, vm, (a, b), task).await;
    releases_wakes_of_exited_programs(store, vm, a, task).await;
    caps_the_raw_pending_count_of_released_wakes(store, vm, (a, b), task).await;
}

/// `a`'s `a_timer` is cancelled by `a` only, once.
async fn cancels_only_its_own(
    store: &dyn WakeStore,
    vm: &VmRow,
    (a, b): (&str, &str),
    a_timer: &WakeRow,
) {
    let user = vm.user_id.as_str();
    assert!(!store
        .cancel_wake(user, &a_timer.id, Some(b), NOW)
        .await
        .unwrap());
    assert!(store
        .cancel_wake(user, &a_timer.id, Some(a), NOW)
        .await
        .unwrap());
    assert!(
        !store
            .cancel_wake(user, &a_timer.id, None, NOW)
            .await
            .unwrap(),
        "once"
    );
    let mine = store.pending_wakes(user, Some(a)).await.unwrap();
    assert_eq!(mine.len(), 1);
}

/// `a` has 1 pending and 2 registered: a third registration passes and is cancelled, a fourth hits
/// the daily cap, and one registered after the window passes again.
async fn caps_a_day_of_registrations(store: &dyn WakeStore, vm: &VmRow, a: &str, task: &str) {
    let third = wake(vm, a, task, false, CREATED + 400);
    assert_eq!(
        store.register_wake(&third, &LIMITS).await.unwrap(),
        Registered::Stored
    );
    assert!(store
        .cancel_wake(&vm.user_id, &third.id, None, NOW)
        .await
        .unwrap());
    let fourth = wake(vm, a, task, false, CREATED + 400);
    let refused = store.register_wake(&fourth, &LIMITS).await.unwrap();
    assert_eq!(refused, Registered::AgentDailyFull);
    let later = WakeRow {
        created_at: CREATED + LIMITS.window_secs,
        ..fourth
    };
    assert_eq!(
        store.register_wake(&later, &LIMITS).await.unwrap(),
        Registered::Stored
    );
    assert!(store
        .cancel_wake(&vm.user_id, &later.id, None, NOW)
        .await
        .unwrap());
}

/// `a_program` fires once; the cancelled `a_timer` never fires.
async fn fires_once(store: &dyn WakeStore, vm: &VmRow, a_program: &WakeRow, a_timer: &WakeRow) {
    let user = vm.user_id.as_str();
    let timeout = FiredReason::Timeout;
    assert!(store
        .fire_wake(user, &a_program.id, timeout, NOW)
        .await
        .unwrap());
    let again = store.fire_wake(user, &a_program.id, timeout, NOW).await;
    assert!(!again.unwrap(), "fires once");
    let cancelled = store.fire_wake(user, &a_timer.id, timeout, NOW).await;
    assert!(!cancelled.unwrap(), "a cancelled wake never fires");
    assert!(!store
        .cancel_wake(user, &a_program.id, None, NOW)
        .await
        .unwrap());
}

/// A restart marks `a`'s program wake once, leaving it pending and timers unmarked; a stale holder
/// marks nothing. The marked wake then fires `vm_restarted`. Last, `b`'s wakes are dropped by agent.
async fn marks_program_wakes_on_a_restart(
    store: &dyn WakeStore,
    vm: &VmRow,
    (a, b): (&str, &str),
    task: &str,
) {
    let program = WakeRow {
        created_at: CREATED + 2 * LIMITS.window_secs,
        ..wake(vm, a, task, true, CREATED + 500)
    };
    assert_eq!(
        store.register_wake(&program, &LIMITS).await.unwrap(),
        Registered::Stored
    );
    let stale = VmRow {
        version: vm.version - 1,
        ..vm.clone()
    };
    assert_eq!(store.mark_restarted_wakes(&stale, NOW).await.unwrap(), 0);
    assert_eq!(store.mark_restarted_wakes(vm, NOW).await.unwrap(), 1);
    let again = store.mark_restarted_wakes(vm, NOW + 1).await.unwrap();
    assert_eq!(again, 0, "marked once");
    let pending = store.vm_pending_wakes(vm).await.unwrap();
    let marked = pending.iter().filter(|w| w.restarted_at == NOW);
    assert_eq!(marked.map(|w| &w.id).collect::<Vec<_>>(), [&program.id]);
    let restarted = FiredReason::VmRestarted;
    let fired = store.fire_wake(&vm.user_id, &program.id, restarted, NOW);
    assert!(fired.await.unwrap());
    let left = store.vm_pending_wakes(vm).await.unwrap();
    assert!(left
        .iter()
        .all(|w| w.kind == WakeKind::Timer && w.agent_id == b));
    let dropped = store
        .cancel_agent_wakes(&vm.user_id, &vm.id, b, NOW)
        .await
        .unwrap();
    assert_eq!(dropped, 1);
    assert_eq!(store.vm_pending_wakes(vm).await.unwrap(), []);
}

/// `a` holds its whole pending cap (2) with program wakes. A registration naming one of them as
/// released passes, an id that is no pending wake releases nothing, and a released wake stays
/// pending and still counts toward the daily cap (3 a window). Ends by dropping `a`'s wakes.
async fn releases_wakes_of_exited_programs(store: &dyn WakeStore, vm: &VmRow, a: &str, task: &str) {
    let at = |n: i64| CREATED + n * LIMITS.window_secs;
    let at_row = |program: bool, n: i64| WakeRow {
        created_at: at(n),
        ..wake(vm, a, task, program, CREATED + 900)
    };
    let (p1, p2) = (at_row(true, 10), at_row(true, 10));
    for row in [&p1, &p2] {
        let stored = store.register_wake(row, &LIMITS).await.unwrap();
        assert_eq!(stored, Registered::Stored);
    }
    let timer = at_row(false, 10);
    let full = store.register_wake(&timer, &LIMITS).await.unwrap();
    assert_eq!(full, Registered::AgentPendingFull);
    let unknown = ["no-such-wake".to_owned()];
    let full = store.register_wake_releasing(&timer, &LIMITS, &unknown);
    assert_eq!(full.await.unwrap(), Registered::AgentPendingFull);
    let first = [p1.id.clone()];
    let freed = store.register_wake_releasing(&timer, &LIMITS, &first);
    assert_eq!(freed.await.unwrap(), Registered::Stored);
    let pending = store.vm_pending_wakes(vm).await.unwrap();
    assert_eq!(pending.len(), 3, "a released wake stays pending");

    let released = [p1.id.clone(), p2.id.clone()];
    let next = at_row(false, 10);
    let daily = store.register_wake_releasing(&next, &LIMITS, &released);
    assert_eq!(
        daily.await.unwrap(),
        Registered::AgentDailyFull,
        "released wakes still count toward the daily cap"
    );
    let later = at_row(false, 12);
    let stored = store.register_wake_releasing(&later, &LIMITS, &released);
    assert_eq!(stored.await.unwrap(), Registered::Stored);
    let dropped = store.cancel_agent_wakes(&vm.user_id, &vm.id, a, NOW);
    assert_eq!(dropped.await.unwrap(), 4);
    assert_eq!(store.vm_pending_wakes(vm).await.unwrap(), []);
}

/// `a` starts and exits programs, one batch of wakes per program (the sequence A, B, C): each
/// batch fills the pending cap, the program exits, and the next registration releases the batch.
/// The raw pending count, released wakes included, stops at twice the agent cap (4); then `b`
/// reaches twice the user cap (6) the same way. Ends by dropping the wakes of `a` and `b`.
async fn caps_the_raw_pending_count_of_released_wakes(
    store: &dyn WakeStore,
    vm: &VmRow,
    (a, b): (&str, &str),
    task: &str,
) {
    // The daily cap is lifted: the pending ceilings are under test.
    let limits = WakeLimits {
        agent_daily: 1_000,
        ..LIMITS
    };
    let (agent_ceiling, user_ceiling) = (
        limits.agent_pending_ceiling(),
        limits.user_pending_ceiling(),
    );
    assert_eq!((agent_ceiling, user_ceiling), (4, 6));
    let at = CREATED + 50 * LIMITS.window_secs;
    let program = |agent: &str| WakeRow {
        created_at: at,
        ..wake(vm, agent, task, true, at + 900)
    };
    let mut held: Vec<String> = Vec::new();
    for agent in [a, b] {
        let mut stored_here = 0;
        // Program after program: every registration names all the wakes held so far as released.
        for _ in 0..=agent_ceiling {
            let row = program(agent);
            let verdict = store.register_wake_releasing(&row, &limits, &held).await;
            match verdict.unwrap() {
                Registered::Stored => {
                    stored_here += 1;
                    held.push(row.id);
                }
                refused => {
                    let user_full = agent == b && stored_here == user_ceiling - agent_ceiling;
                    let expected = if user_full {
                        Registered::UserPendingFull
                    } else {
                        Registered::AgentPendingFull
                    };
                    assert_eq!(refused, expected, "{agent} after {stored_here} wakes");
                    break;
                }
            }
        }
        let expected = if agent == a {
            agent_ceiling
        } else {
            user_ceiling - agent_ceiling
        };
        assert_eq!(stored_here, expected, "wakes `{agent}` could hold");
    }
    let pending = store.vm_pending_wakes(vm).await.unwrap();
    assert_eq!(i64::try_from(pending.len()).unwrap(), user_ceiling);
    for agent in [a, b] {
        store
            .cancel_agent_wakes(&vm.user_id, &vm.id, agent, NOW)
            .await
            .unwrap();
    }
    assert_eq!(store.vm_pending_wakes(vm).await.unwrap(), []);
}
