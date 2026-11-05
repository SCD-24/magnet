//! Rechecks of live connections: when a watch cuts, and that it stops with its connection.

use std::time::Duration;

use futures_util::future::join_all;
use tokio::time::{sleep, timeout, Instant};
use tonic::Code;

use super::gate::{
    cut_signal, until_cut, Recheck, CAUSE_GATE_UNAVAILABLE, CAUSE_GRANT_ENDED, RECHECK_EVERY,
};
use super::gate_tests::{
    FakeGuard, Reply, AGENT, ALLOW, ASK, HOST, UNSPECIFIED, USER, USER_CONTROL,
};
use super::shadow::MAX_CONCURRENT_CHECKS;

#[tokio::test(start_paused = true)]
async fn watch_cuts_at_the_first_recheck_answering_approval_required() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let watch = guard.gate().admit(USER, AGENT, HOST).await.unwrap();
    guard.answer(Reply::Say(ASK));
    let started = Instant::now();
    assert_eq!(watch.until_cut().await, CAUSE_GRANT_ENDED);
    assert_eq!(started.elapsed(), RECHECK_EVERY);
}

#[tokio::test(start_paused = true)]
async fn watch_cuts_after_two_failed_rechecks_not_one() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let watch = guard.gate().admit(USER, AGENT, HOST).await.unwrap();
    guard.answer(Reply::Fail(Code::Unavailable));
    let started = Instant::now();
    assert_eq!(watch.until_cut().await, CAUSE_GATE_UNAVAILABLE);
    assert_eq!(started.elapsed(), RECHECK_EVERY * 2);
}

#[tokio::test(start_paused = true)]
async fn a_good_recheck_resets_the_failed_count() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let watch = guard.gate().admit(USER, AGENT, HOST).await.unwrap();
    guard.answer(Reply::Fail(Code::Unavailable));
    let started = Instant::now();
    let cut = tokio::spawn(watch.until_cut());
    sleep(RECHECK_EVERY + Duration::from_secs(1)).await;
    guard.answer(Reply::Say(ALLOW));
    sleep(RECHECK_EVERY).await;
    guard.answer(Reply::Fail(Code::Unavailable));
    assert_eq!(cut.await.unwrap(), CAUSE_GATE_UNAVAILABLE);
    assert_eq!(started.elapsed(), RECHECK_EVERY * 4);
}

#[tokio::test(start_paused = true)]
async fn recheck_asks_fresh_past_a_cached_allow() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let gate = guard.gate();
    gate.admit(USER, AGENT, HOST).await.unwrap();
    gate.admit(USER, AGENT, HOST).await.unwrap();
    assert_eq!(FakeGuard::count(&guard.checks), 1);
    guard.answer(Reply::Say(ASK));
    assert_eq!(gate.recheck(USER, AGENT, HOST).await, Recheck::Ended);
}

#[tokio::test(start_paused = true)]
async fn recheck_answers() {
    for (check, want) in [
        (Reply::Say(ALLOW), Recheck::Keep),
        (Reply::Say(USER_CONTROL), Recheck::Keep),
        (Reply::Say(ASK), Recheck::Ended),
        (Reply::Say(UNSPECIFIED), Recheck::Failed),
        (Reply::Fail(Code::NotFound), Recheck::Failed),
        (Reply::Hang, Recheck::Failed),
    ] {
        let gate = FakeGuard::new(check).gate();
        assert_eq!(gate.recheck(USER, AGENT, HOST).await, want);
    }
}

#[tokio::test(start_paused = true)]
async fn rechecks_past_the_cap_queue_instead_of_failing() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    guard.delaying(Duration::from_secs(1));
    let gate = guard.gate();
    let all = MAX_CONCURRENT_CHECKS + 8;
    let rechecks = (0..all).map(|_| gate.recheck(USER, AGENT, HOST));
    let answers = join_all(rechecks).await;
    assert!(answers.iter().all(|a| *a == Recheck::Keep));
    assert_eq!(FakeGuard::count(&guard.checks), all);
}

#[tokio::test(start_paused = true)]
async fn closed_tunnel_stops_its_recheck_and_leaves_the_tracker() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let gate = guard.gate();
    let watch = gate.admit(USER, AGENT, HOST).await.unwrap();
    assert_eq!(gate.live_tunnels(), 1);
    until_cut(Some(watch), async {}).await;
    assert_eq!(gate.live_tunnels(), 0);
    let asked = FakeGuard::count(&guard.checks);
    sleep(RECHECK_EVERY * 3).await;
    assert_eq!(FakeGuard::count(&guard.checks), asked);
}

#[tokio::test(start_paused = true)]
async fn until_cut_drops_the_served_future_on_a_cut() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let gate = guard.gate();
    let watch = gate.admit(USER, AGENT, HOST).await.unwrap();
    guard.answer(Reply::Say(ASK));
    until_cut(Some(watch), std::future::pending::<()>()).await;
    assert_eq!(gate.live_tunnels(), 0);
}

#[tokio::test(start_paused = true)]
async fn no_watch_never_signals_a_cut() {
    let waited = timeout(RECHECK_EVERY * 100, cut_signal(None)).await;
    assert!(waited.is_err());
}
