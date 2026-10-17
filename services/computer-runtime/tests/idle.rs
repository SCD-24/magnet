//! The idle loop, driven by a fake clock.
mod common;

use common::{shared, Fixture, USER};
use computer_runtime::config::IdleTimers;
use computer_runtime::machine::VmState;

const TIMERS: IdleTimers = IdleTimers {
    pause_after: 600,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};

fn reasons(f: &Fixture) -> Vec<String> {
    f.store.events().into_iter().map(|e| e.reason).collect()
}

#[tokio::test]
async fn running_vm_pauses_after_ten_minutes_idle_and_hibernates_after_two_hours() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let base = f.store.events().len();

    f.clock.advance(599);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    assert_eq!(f.store.rows()[0].state, VmState::Running);

    f.clock.advance(1);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Paused);
    assert_eq!(f.store.events().len(), base + 1);
    assert_eq!(f.driver.count("pause"), 1);

    // A second scan with nothing newly idle changes nothing.
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);

    f.clock.advance(7_200 - 600);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Hibernated);
    assert_eq!(f.store.events().len(), base + 2);
    assert_eq!(f.driver.count("hibernate"), 1);
    assert_eq!(&reasons(&f)[base..], ["pause", "hibernate"]);
}

#[tokio::test]
async fn each_vm_moves_at_most_one_step_per_scan() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(3 * 7_200);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Paused);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Hibernated);
}

#[tokio::test]
async fn hibernated_vm_is_archived_after_thirty_days() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.clock.advance(2_592_000 - 1);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    f.clock.advance(1);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Archived);
    assert_eq!(reasons(&f).last().map(String::as_str), Some("archive"));
}

#[tokio::test]
async fn ensure_running_resumes_from_each_idle_step_and_restarts_the_timer() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(600);
    f.lifecycle.idle_tick(&TIMERS).await;
    assert_eq!(f.store.rows()[0].state, VmState::Paused);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(f.store.rows()[0].state, VmState::Running);
    assert_eq!(f.driver.count("resume"), 1);

    // Activity restarted the idle clock: another 599s keeps it running.
    f.clock.advance(599);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);

    f.clock.advance(1 + 7_200);
    f.lifecycle.idle_tick(&TIMERS).await;
    f.lifecycle.idle_tick(&TIMERS).await;
    assert_eq!(f.store.rows()[0].state, VmState::Hibernated);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(f.store.rows()[0].state, VmState::Running);
    assert_eq!(f.driver.count("restore"), 1);
}

#[tokio::test]
async fn ensure_running_on_a_running_vm_counts_as_activity() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(500);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(500);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    f.clock.advance(100);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
}

#[tokio::test]
async fn a_failing_pause_is_skipped_and_retried_on_the_next_scan() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(600);
    f.driver.fail_on("pause");
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    assert_eq!(f.store.rows()[0].state, VmState::Running);
    f.driver.succeed_on("pause");
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Paused);
}
