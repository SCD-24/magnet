//! `wake_when`, `list_wakes` and `cancel_wake` from the action path: answered by the runtime, never
//! sent to the daemon, a timer never wakes the VM, a program wake needs its program running, and
//! the timeout and caps are enforced. Also the user's own list and cancel.

use std::sync::Arc;

use computer_runtime::clock::Clock;
use computer_runtime::config::WakeLimits;
use computer_runtime::control::LockStore;
use computer_runtime::execute::{ActionStore, Outcome};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmState;
use computer_runtime::memory::MemWakes;
use computer_runtime::store::VmRow;
use computer_runtime::wake::{FiredReason, Registered, WakeStore};
use serde_json::{json, Value};
use tonic::{Code, Status};

use crate::common::actions::{env, run_tool, start_web, Env, OTHER_USER, TASK};
use crate::common::wake::wake;
use crate::common::{shared, Fixture, AGENT, IMAGE, USER};

/// A second agent of `USER`.
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const WAKE_WHEN: &str = "computer@1:wake_when";
const LIST: &str = "computer@1:list_wakes";
const CANCEL: &str = "computer@1:cancel_wake";
const SECS_PER_MINUTE: i64 = 60;

/// An action `Env` whose lifecycle records wakes in the returned store.
pub(crate) fn wake_env() -> (Env<Fixture>, Arc<MemWakes>) {
    let mut e = env();
    let store = e.f.store.clone();
    let wakes = Arc::new(MemWakes::new(store.clone()));
    let clock = e.f.clock.clone();
    let lifecycle = Lifecycle::new(store.clone(), e.f.driver.clone(), clock, IMAGE.into())
        .with_settings(store)
        .with_desktops(e.desktops.clone())
        .with_locks(e.locks.clone() as Arc<dyn LockStore>)
        .with_actions(e.actions.clone() as Arc<dyn ActionStore>)
        .with_programs(e.programs.clone())
        .with_wakes(wakes.clone())
        .with_wake_limits(WakeLimits::default());
    e.lifecycle = Arc::new(lifecycle);
    (e, wakes)
}

/// The JSON answer of a wake action with `arguments`.
#[allow(clippy::result_large_err)]
pub(crate) async fn answer(
    e: &Env<Fixture>,
    tool: &str,
    arguments: Value,
) -> Result<Value, Status> {
    let Outcome::Executed(output) = run_tool(e, tool, arguments).await? else {
        panic!("not executed");
    };
    assert_eq!(output.content_type, "application/json");
    Ok(serde_json::from_slice(&output.result).unwrap())
}

/// Registers a wake with `arguments` and answers its id.
pub(crate) async fn register(e: &Env<Fixture>, arguments: Value) -> String {
    let answer = answer(e, WAKE_WHEN, arguments).await.unwrap();
    answer["wake_id"].as_str().unwrap().to_owned()
}

fn assert_refused(err: &Status, code: Code, prefix: &str) {
    assert_eq!(err.code(), code, "{err:?}");
    assert!(err.message().starts_with(prefix), "{err:?}");
}

#[tokio::test]
async fn a_timer_is_registered_listed_and_cancelled_without_the_daemon() {
    let (e, wakes) = wake_env();
    let now = e.f.clock.now_secs();
    let args = json!({ "note": "check the build", "timeout_minutes": 30 });
    let registered = answer(&e, WAKE_WHEN, args).await.unwrap();
    let id = registered["wake_id"].as_str().unwrap().to_owned();
    assert_eq!(registered["fires_by"], json!(now + 30 * SECS_PER_MINUTE));
    assert_eq!(registered["holds_vm_awake"], json!(false));
    assert_eq!(registered.get("overdue"), None);
    assert!(registered["message"]
        .as_str()
        .unwrap()
        .contains("End your turn now"));

    let listed = answer(&e, LIST, json!({})).await.unwrap();
    let expected = json!({ "wake_id": id, "kind": "timer", "program": null,
        "note": "check the build", "fires_by": now + 30 * SECS_PER_MINUTE, "created_at": now,
        "overdue": false });
    assert_eq!(listed, json!({ "wakes": [expected] }));

    let cancelled = answer(&e, CANCEL, json!({ "wake_id": id })).await.unwrap();
    assert_eq!(cancelled, json!({ "wake_id": id, "cancelled": true }));
    assert_eq!(
        answer(&e, LIST, json!({})).await.unwrap(),
        json!({ "wakes": [] })
    );
    let again = answer(&e, CANCEL, json!({ "wake_id": id }))
        .await
        .unwrap_err();
    assert_refused(&again, Code::NotFound, "wake_not_found");
    assert!(e.desktops.inputs().is_empty(), "nothing reached the daemon");
    assert_eq!(wakes.events(), [], "a cancel appends no event");
}

#[tokio::test]
async fn a_listed_wake_is_overdue_from_its_deadline_on() {
    let (e, _) = wake_env();
    let args = json!({ "note": "n", "timeout_minutes": 1 });
    let id = register(&e, args).await;
    for (step, overdue) in [(SECS_PER_MINUTE - 1, false), (1, true), (1, true)] {
        e.f.clock.advance(step);
        let listed = answer(&e, LIST, json!({})).await.unwrap();
        let wake = &listed["wakes"][0];
        assert_eq!(
            (&wake["wake_id"], &wake["overdue"]),
            (&json!(id), &json!(overdue))
        );
    }
}

#[tokio::test]
async fn a_timer_never_wakes_a_sleeping_vm() {
    let (e, wakes) = wake_env();
    start_web(&e).await;
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    let calls = e.f.driver.calls().len();
    register(&e, json!({ "note": "later" })).await;
    assert_eq!(e.f.store.rows()[0].state, VmState::Paused);
    assert_eq!(e.f.driver.calls().len(), calls, "no driver call");
    assert_eq!(wakes.wakes().len(), 1);
}

#[tokio::test]
async fn the_timeout_defaults_to_an_hour_and_is_capped() {
    let (e, wakes) = wake_env();
    let now = e.f.clock.now_secs();
    let answer_default = answer(&e, WAKE_WHEN, json!({ "note": "n" })).await.unwrap();
    assert_eq!(
        answer_default["fires_by"],
        json!(now + 60 * SECS_PER_MINUTE)
    );
    let too_long = json!({ "note": "n", "timeout_minutes": 241 });
    let refused = answer(&e, WAKE_WHEN, too_long).await.unwrap_err();
    assert_refused(&refused, Code::InvalidArgument, "wake_timeout_out_of_range");
    assert_eq!(wakes.wakes().len(), 1);
}

#[tokio::test]
async fn a_pending_wake_past_the_agent_cap_is_refused_with_a_clear_message() {
    let (e, wakes) = wake_env();
    let cap = WakeLimits::default().agent_pending;
    for _ in 0..cap {
        register(&e, json!({ "note": "n" })).await;
    }
    let refused = answer(&e, WAKE_WHEN, json!({ "note": "n" }))
        .await
        .unwrap_err();
    assert_refused(&refused, Code::ResourceExhausted, "wake_limit_reached");
    assert!(refused.message().contains("per-agent cap"), "{refused:?}");
    assert!(refused.message().contains(&format!("{cap} pending wakes")));
    assert_eq!(wakes.wakes().len(), usize::try_from(cap).unwrap());
}

/// Registers a program wake on `web` until the agent cap refuses; the ids of the stored ones.
async fn fill_agent_cap_with_program_wakes(e: &Env<Fixture>) -> Vec<String> {
    start_web(e).await;
    let mut ids = Vec::new();
    for _ in 0..WakeLimits::default().agent_pending {
        ids.push(register(e, json!({ "note": "n", "program": "web" })).await);
    }
    ids
}

#[tokio::test]
async fn a_running_programs_wakes_keep_counting_toward_the_agent_cap() {
    let (e, wakes) = wake_env();
    let ids = fill_agent_cap_with_program_wakes(&e).await;
    let refused = answer(&e, WAKE_WHEN, json!({ "note": "n" }))
        .await
        .unwrap_err();
    assert_refused(&refused, Code::ResourceExhausted, "wake_limit_reached");
    assert!(refused.message().contains("per-agent cap"), "{refused:?}");
    assert_eq!(wakes.wakes().len(), ids.len());
}

#[tokio::test]
async fn an_exited_programs_wakes_free_their_slots_and_stay_pending_for_the_sweep() {
    let (e, wakes) = wake_env();
    let ids = fill_agent_cap_with_program_wakes(&e).await;
    e.desktops.exit_programs(AGENT);
    let fresh = register(&e, json!({ "note": "n" })).await;
    let all = wakes.wakes();
    assert_eq!(all.len(), ids.len() + 1);
    assert!(
        all.iter().all(|(_, ended)| ended.is_none()),
        "nothing was cancelled or fired by the registration"
    );
    let pending = answer(&e, LIST, json!({})).await.unwrap();
    assert_eq!(pending["wakes"].as_array().unwrap().len(), ids.len() + 1);
    assert!(pending["wakes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w["wake_id"] == json!(fresh)));
}

#[tokio::test]
async fn a_program_that_cannot_be_asked_about_frees_nothing() {
    let (e, wakes) = wake_env();
    let ids = fill_agent_cap_with_program_wakes(&e).await;
    e.desktops.exit_programs(AGENT);
    e.desktops.fail_on("running_program_names");
    let refused = answer(&e, WAKE_WHEN, json!({ "note": "n" }))
        .await
        .unwrap_err();
    assert_refused(&refused, Code::ResourceExhausted, "wake_limit_reached");
    assert_eq!(wakes.wakes().len(), ids.len());
}

#[tokio::test]
async fn cycling_programs_cannot_hold_more_than_twice_the_agent_cap() {
    let (e, wakes) = wake_env();
    start_web(&e).await;
    let vm = e.f.store.rows().remove(0);
    let cap = usize::try_from(WakeLimits::default().agent_pending).unwrap();
    let mut stored = 0;
    // Programs A, B, C, ...: register up to the cap, let the program exit, start the next one.
    for n in 0..4 {
        let name = format!("program-{n}");
        e.desktops.run_program(&vm.id, AGENT, &name);
        loop {
            match answer(&e, WAKE_WHEN, json!({ "note": "n", "program": name })).await {
                Ok(_) => stored += 1,
                Err(refused) => {
                    assert_refused(&refused, Code::ResourceExhausted, "wake_limit_reached");
                    break;
                }
            }
        }
        e.desktops.exit_programs(AGENT);
    }
    assert_eq!(
        stored,
        2 * cap,
        "released wakes still count toward twice the cap"
    );
    assert_eq!(wakes.wakes().len(), 2 * cap);
    let refused = answer(&e, WAKE_WHEN, json!({ "note": "n" }))
        .await
        .unwrap_err();
    assert!(refused.message().contains("per-agent cap"), "{refused:?}");
}

#[tokio::test]
async fn an_exited_program_of_another_agent_frees_a_slot_of_the_user_cap() {
    let (e, wakes) = wake_env();
    start_web(&e).await;
    let vm = e.f.store.rows().remove(0);
    let user_pending = WakeLimits::default().user_pending;
    let lifted = WakeLimits {
        agent_pending: user_pending,
        ..WakeLimits::default()
    };
    e.desktops.run_program(&vm.id, OTHER_AGENT, "web");
    for _ in 0..user_pending {
        let theirs = wake(&vm, OTHER_AGENT, TASK, true, i64::MAX);
        let stored = wakes.register_wake(&theirs, &lifted).await;
        assert_eq!(stored.unwrap(), Registered::Stored);
    }
    let refused = answer(&e, WAKE_WHEN, json!({ "note": "n" }))
        .await
        .unwrap_err();
    assert!(refused.message().contains("per-user cap"), "{refused:?}");
    e.desktops.exit_programs(OTHER_AGENT);
    register(&e, json!({ "note": "n" })).await;
    assert_eq!(
        wakes.wakes().len(),
        usize::try_from(user_pending).unwrap() + 1
    );
}

#[tokio::test]
async fn the_user_cap_refusal_names_the_per_user_cap_and_the_wakes_the_agent_cannot_see() {
    let (e, wakes) = wake_env();
    start_web(&e).await;
    let vm = e.f.store.rows().remove(0);
    let user_pending = WakeLimits::default().user_pending;
    let user_cap = usize::try_from(user_pending).unwrap();
    // Another agent of the same user holds the whole per-user cap (its own cap lifted here), so
    // the caller has no pending wake of its own.
    let lifted = WakeLimits {
        agent_pending: user_pending,
        ..WakeLimits::default()
    };
    for _ in 0..user_cap {
        let theirs = wake(&vm, OTHER_AGENT, TASK, false, i64::MAX);
        let stored = wakes.register_wake(&theirs, &lifted).await;
        assert_eq!(stored.unwrap(), Registered::Stored);
    }
    let refused = answer(&e, WAKE_WHEN, json!({ "note": "n" }))
        .await
        .unwrap_err();
    assert_refused(&refused, Code::ResourceExhausted, "wake_limit_reached");
    let message = refused.message();
    assert!(message.contains("per-user cap"), "{message}");
    assert!(
        message.contains(&format!("{user_cap} pending wakes")),
        "{message}"
    );
    assert!(message.contains("other agents"), "{message}");
    assert_eq!(wakes.wakes().len(), user_cap);
}

#[tokio::test]
async fn a_program_wake_needs_its_program_running_and_holds_the_vm() {
    let (e, wakes) = wake_env();
    start_web(&e).await;
    let args = json!({ "note": "n", "program": "api" });
    let refused = answer(&e, WAKE_WHEN, args).await.unwrap_err();
    assert_refused(
        &refused,
        Code::FailedPrecondition,
        "wake_program_not_running",
    );
    let args = json!({ "note": "n", "program": "web" });
    let registered = answer(&e, WAKE_WHEN, args).await.unwrap();
    assert_eq!(registered["holds_vm_awake"], json!(true));
    let listed = answer(&e, LIST, json!({})).await.unwrap();
    assert_eq!(listed["wakes"][0]["program"], json!("web"));
    assert_eq!(wakes.wakes().len(), 1);
}

#[tokio::test]
async fn an_agent_neither_lists_nor_cancels_another_agents_wake() {
    let (e, wakes) = wake_env();
    start_web(&e).await;
    let vm = e.f.store.rows().remove(0);
    let theirs = wake(&vm, OTHER_AGENT, TASK, false, i64::MAX);
    let stored = wakes.register_wake(&theirs, &WakeLimits::default()).await;
    assert_eq!(stored.unwrap(), Registered::Stored);
    assert_eq!(
        answer(&e, LIST, json!({})).await.unwrap(),
        json!({ "wakes": [] })
    );
    let refused = answer(&e, CANCEL, json!({ "wake_id": theirs.id })).await;
    assert_refused(&refused.unwrap_err(), Code::NotFound, "wake_not_found");
}

/// `OTHER_AGENT` has a pending timer wake on `e`'s VM; the Guard's allowance for naming it is
/// not the runtime's to check (the action hash binds `agent_id`), so these run as an allowed call.
async fn their_wake(e: &Env<Fixture>, wakes: &MemWakes) -> String {
    start_web(e).await;
    let vm = e.f.store.rows().remove(0);
    let theirs = wake(&vm, OTHER_AGENT, TASK, false, i64::MAX);
    let stored = wakes.register_wake(&theirs, &WakeLimits::default()).await;
    assert_eq!(stored.unwrap(), Registered::Stored);
    theirs.id
}

#[tokio::test]
async fn an_allowed_call_lists_and_cancels_the_named_agents_pending_wake_only() {
    let (e, wakes) = wake_env();
    let id = their_wake(&e, &wakes).await;
    let mine = register(&e, json!({ "note": "mine" })).await;
    let listed = answer(&e, LIST, json!({ "agent_id": OTHER_AGENT }))
        .await
        .unwrap();
    assert_eq!(listed["agent_id"], json!(OTHER_AGENT));
    assert!(listed["notes"].as_str().unwrap().contains("untrusted"));
    let ids: Vec<&str> = listed["wakes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["wake_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, [id.as_str()]);
    let own = answer(&e, LIST, json!({ "agent_id": AGENT }))
        .await
        .unwrap();
    assert_eq!(
        own["wakes"][0]["wake_id"],
        json!(mine),
        "naming itself is its own list"
    );
    assert!(own.get("notes").is_none());
    // The named agent's id does not open the caller's own wake, nor another id the agent's wake.
    let wrong = json!({ "wake_id": mine, "agent_id": OTHER_AGENT });
    let refused = answer(&e, CANCEL, wrong).await.unwrap_err();
    assert_refused(&refused, Code::NotFound, "wake_not_found");
    let cancelled = json!({ "wake_id": id, "agent_id": OTHER_AGENT });
    let done = answer(&e, CANCEL, cancelled).await.unwrap();
    assert_eq!(
        done,
        json!({ "wake_id": id, "agent_id": OTHER_AGENT, "cancelled": true })
    );
    let ended = wakes
        .wakes()
        .into_iter()
        .find(|(w, _)| w.id == id)
        .unwrap()
        .1;
    assert_eq!(ended.unwrap().1, "cancelled");
    assert_eq!(wakes.events(), [], "a cancel appends no wake_fired event");
    assert_eq!(wakes.wakes().iter().filter(|(_, e)| e.is_none()).count(), 1);
}

#[tokio::test]
async fn a_cancel_of_a_wake_that_already_fired_or_ended_is_not_found() {
    let (e, wakes) = wake_env();
    let id = their_wake(&e, &wakes).await;
    let fired = wakes.fire_wake(USER, &id, FiredReason::Condition, 1).await;
    assert!(fired.unwrap());
    let args = json!({ "wake_id": id, "agent_id": OTHER_AGENT });
    let refused = answer(&e, CANCEL, args).await.unwrap_err();
    assert_refused(&refused, Code::NotFound, "wake_not_found");
    assert_eq!(wakes.events().len(), 1, "firing is untouched");
    let again = answer(&e, CANCEL, json!({ "wake_id": id }))
        .await
        .unwrap_err();
    assert_refused(&again, Code::NotFound, "wake_not_found");
}

#[tokio::test]
async fn a_named_agent_of_another_user_has_no_wake_to_list_or_cancel() {
    let (e, wakes) = wake_env();
    start_web(&e).await;
    let vm = e.f.store.rows().remove(0);
    let foreign_vm = VmRow {
        user_id: OTHER_USER.into(),
        ..vm.clone()
    };
    let theirs = wake(&foreign_vm, OTHER_AGENT, TASK, false, i64::MAX);
    let stored = wakes.register_wake(&theirs, &WakeLimits::default()).await;
    assert_eq!(stored.unwrap(), Registered::Stored);
    let listed = answer(&e, LIST, json!({ "agent_id": OTHER_AGENT }))
        .await
        .unwrap();
    assert_eq!(listed["wakes"], json!([]));
    let args = json!({ "wake_id": theirs.id, "agent_id": OTHER_AGENT });
    let refused = answer(&e, CANCEL, args).await.unwrap_err();
    assert_refused(&refused, Code::NotFound, "wake_not_found");
    let ended = wakes
        .wakes()
        .into_iter()
        .find(|(w, _)| w.id == theirs.id)
        .unwrap()
        .1;
    assert_eq!(ended, None, "still pending");
}

#[tokio::test]
async fn the_user_lists_and_cancels_the_wakes_of_their_agents_only() {
    let (e, wakes) = wake_env();
    let id = register(&e, json!({ "note": "n" })).await;
    let all = e.lifecycle.list_wakes(USER, None).await.unwrap();
    assert_eq!(
        all.iter().map(|w| w.id.as_str()).collect::<Vec<_>>(),
        [id.as_str()]
    );
    assert_eq!(
        e.lifecycle
            .list_wakes(USER, Some(OTHER_AGENT))
            .await
            .unwrap(),
        []
    );
    assert_eq!(e.lifecycle.list_wakes(OTHER_USER, None).await.unwrap(), []);
    let stranger = e.lifecycle.cancel_wake(OTHER_USER, &id).await.unwrap_err();
    assert_eq!(stranger.code(), Code::NotFound);
    e.lifecycle.cancel_wake(USER, &id).await.unwrap();
    let ended = wakes.wakes().remove(0).1.unwrap();
    assert_eq!(ended.1, "cancelled");
    assert_eq!(wakes.events(), []);
}
