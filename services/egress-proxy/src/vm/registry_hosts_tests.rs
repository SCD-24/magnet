//! The registry caches and the per-VM call bound: what is reused, what is asked
//! again, how often, and for how long.

use std::time::Duration;

use guard_proto::guard::v1::DevEgressMode;
use tonic::Code;

use super::dev_gate::DevGate;
use super::dev_gate_tests::FakeDev;
use super::gate::Who;
use super::registry_hosts::{
    RegistryAllows, RegistryAsks, MAX_REGISTRY_ALLOWS, MAX_REGISTRY_REFUSALS, MAX_REGISTRY_VMS,
    REGISTRY_ALLOW_TTL, REGISTRY_ASKS_PER_VM, REGISTRY_ASK_WINDOW, REGISTRY_REFUSE_TTL,
};
use super::shadow::CHECK_TIMEOUT;

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
const HOST: &str = "pkg.example.org";
const VM: &str = "VM01";
const OTHER_VM: &str = "VM02";

fn who(user: &'static str, agent: &'static str) -> Who<'static> {
    Who {
        user: Some(user),
        agent: Some(agent),
        system: false,
        attached_secrets: true,
        shared_root: false,
        placement_failure: None,
    }
}

fn allowing() -> std::sync::Arc<FakeDev> {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    fake.answer_registry(Ok(true));
    fake
}

#[test]
fn the_ttls_are_never_above_5_seconds_and_the_window_outlasts_a_call() {
    assert!(REGISTRY_ALLOW_TTL <= Duration::from_secs(5));
    assert!(REGISTRY_REFUSE_TTL <= Duration::from_secs(5));
    assert!(
        REGISTRY_ASK_WINDOW > CHECK_TIMEOUT,
        "bounds calls in flight"
    );
}

#[tokio::test(start_paused = true)]
async fn an_allow_is_reused_for_the_same_user_agent_and_host_only() {
    let fake = allowing();
    let gate = fake.gate();
    let me = who(USER, AGENT);
    assert!(gate.check_registry_host(VM, &me, HOST).await);
    assert!(gate.check_registry_host(VM, &me, "PKG.example.org.").await);
    assert_eq!(fake.registry_asks(), 1);
    let other_agent = who(USER, OTHER_AGENT);
    assert!(gate.check_registry_host(VM, &other_agent, HOST).await);
    assert_eq!(fake.registry_asks(), 2, "another agent asks again");
    let other_user = who(OTHER_USER, AGENT);
    assert!(gate.check_registry_host(VM, &other_user, HOST).await);
    assert!(gate.check_registry_host(VM, &me, "other.example.org").await);
    assert_eq!(fake.registry_asks(), 4);
}

#[tokio::test(start_paused = true)]
async fn an_error_is_asked_again_and_a_refusal_is_reused_for_5_seconds() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    let gate = fake.gate();
    let me = who(USER, AGENT);
    for answer in [Err(Code::Unavailable), Err(Code::Internal)] {
        fake.answer_registry(answer);
        assert!(!gate.check_registry_host(VM, &me, HOST).await);
    }
    assert_eq!(fake.registry_asks(), 2, "errors are not kept");
    fake.answer_registry(Ok(false));
    assert!(!gate.check_registry_host(VM, &me, HOST).await);
    fake.answer_registry(Ok(true));
    assert!(!gate.check_registry_host(VM, &me, "PKG.example.org.").await);
    tokio::time::advance(REGISTRY_REFUSE_TTL.saturating_sub(Duration::from_millis(1))).await;
    assert!(!gate.check_registry_host(VM, &me, HOST).await);
    assert_eq!(fake.registry_asks(), 3, "the refusal is reused");
    tokio::time::advance(Duration::from_millis(1)).await;
    assert!(gate.check_registry_host(VM, &me, HOST).await);
    assert_eq!(fake.registry_asks(), 4, "asked again after the TTL");
}

#[tokio::test(start_paused = true)]
async fn a_timeout_is_not_kept() {
    let fake = allowing();
    let gate = fake.gate();
    let me = who(USER, AGENT);
    *fake.hang.lock().unwrap() = true;
    let ask = gate.check_registry_host(VM, &me, HOST);
    tokio::pin!(ask);
    tokio::time::advance(CHECK_TIMEOUT + Duration::from_millis(1)).await;
    assert!(!ask.await);
    *fake.hang.lock().unwrap() = false;
    assert!(gate.check_registry_host(VM, &me, HOST).await);
    assert_eq!(fake.registry_asks(), 2);
}

#[tokio::test(start_paused = true)]
async fn one_vm_starts_at_most_its_bound_of_calls_per_window() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    fake.answer_registry(Err(Code::Unavailable));
    let gate = fake.gate();
    let me = who(USER, AGENT);
    for i in 0..REGISTRY_ASKS_PER_VM + 8 {
        let host = format!("h{i}.example.org");
        assert!(!gate.check_registry_host(VM, &me, &host).await);
    }
    assert_eq!(fake.registry_asks(), REGISTRY_ASKS_PER_VM, "errors count");
    fake.answer_registry(Ok(true));
    assert!(
        !gate.check_registry_host(VM, &me, HOST).await,
        "fail closed"
    );
    assert_eq!(fake.registry_asks(), REGISTRY_ASKS_PER_VM);
    assert!(gate.check_registry_host(OTHER_VM, &me, HOST).await);
    assert_eq!(fake.registry_asks(), REGISTRY_ASKS_PER_VM + 1, "own bound");
    tokio::time::advance(REGISTRY_ASK_WINDOW).await;
    assert!(gate.check_registry_host(VM, &me, "new.example.org").await);
    assert_eq!(fake.registry_asks(), REGISTRY_ASKS_PER_VM + 2);
}

#[tokio::test(start_paused = true)]
async fn a_refusal_is_kept_per_vm_and_never_turns_into_an_allow() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    let gate = fake.gate();
    let me = who(USER, AGENT);
    assert!(!gate.check_registry_host(VM, &me, HOST).await);
    fake.answer_registry(Ok(true));
    assert!(gate.check_registry_host(OTHER_VM, &me, HOST).await);
    assert_eq!(fake.registry_asks(), 2, "the other VM asks");
    assert!(
        !gate.check_registry_host(VM, &me, HOST).await,
        "the allow now cached for this agent does not lift the refusal"
    );
    assert_eq!(fake.registry_asks(), 2);
}

#[tokio::test(start_paused = true)]
async fn the_refusal_cache_stops_growing_at_its_cap() {
    let asks = RegistryAsks::default();
    assert!(asks.take(VM));
    for i in 0..=MAX_REGISTRY_REFUSALS {
        asks.store_refusal(VM, format!("h{i}.example.org"));
    }
    assert!(asks.refused(VM, "h0.example.org"));
    let over = format!("h{MAX_REGISTRY_REFUSALS}.example.org");
    assert!(!asks.refused(VM, &over), "over the cap");
    asks.store_refusal(OTHER_VM, HOST.to_owned());
    assert!(
        !asks.refused(OTHER_VM, HOST),
        "an untracked VM keeps nothing"
    );
}

#[tokio::test(start_paused = true)]
async fn a_new_vm_past_the_vm_cap_is_refused_until_one_goes_idle() {
    let asks = RegistryAsks::default();
    for i in 0..MAX_REGISTRY_VMS {
        assert!(asks.take(&format!("VM{i}")));
    }
    assert!(!asks.take(OTHER_VM));
    assert!(asks.take("VM0"), "a tracked VM keeps its bound");
    tokio::time::advance(REGISTRY_ASK_WINDOW).await;
    assert!(asks.take(OTHER_VM));
}

#[tokio::test(start_paused = true)]
async fn an_allow_is_gone_after_5_seconds() {
    let fake = allowing();
    let gate = fake.gate();
    let me = who(USER, AGENT);
    assert!(gate.check_registry_host(VM, &me, HOST).await);
    fake.answer_registry(Ok(false));
    tokio::time::advance(Duration::from_millis(4_999)).await;
    assert!(gate.check_registry_host(VM, &me, HOST).await);
    assert_eq!(fake.registry_asks(), 1);
    tokio::time::advance(Duration::from_millis(1)).await;
    assert!(!gate.check_registry_host(VM, &me, HOST).await);
    assert_eq!(fake.registry_asks(), 2);
}

#[tokio::test(start_paused = true)]
async fn the_cache_stops_growing_at_its_cap_until_entries_expire() {
    let cache = RegistryAllows::default();
    let key = |i: usize| {
        (
            USER.to_owned(),
            AGENT.to_owned(),
            format!("h{i}.example.org"),
        )
    };
    for i in 0..=MAX_REGISTRY_ALLOWS {
        cache.store(key(i));
    }
    assert!(cache.allowed(&key(0)));
    assert!(!cache.allowed(&key(MAX_REGISTRY_ALLOWS)), "over the cap");
    tokio::time::advance(REGISTRY_ALLOW_TTL).await;
    cache.store(key(MAX_REGISTRY_ALLOWS));
    assert!(cache.allowed(&key(MAX_REGISTRY_ALLOWS)));
    assert!(!cache.allowed(&key(0)));
}
