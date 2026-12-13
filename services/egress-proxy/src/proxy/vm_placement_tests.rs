//! #900: the agent a connection names must be placed on the connection's VM. A root agent writes
//! the agent line itself, so an agent the Guard does not place there keeps no identity: it gets no
//! secret attached to the agent it named, and with the development rules on it is refused
//! `no_agent_identity`.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use guard_proto::guard::v1::DevEgressMode;
use tonic::Code;

use crate::proxy::vm_intercept_tests::{
    assert_has, assert_lacks, assert_opaque, assert_status, default_reply, intercepted, rig_with,
    seen, store_pinned_to, through, Rig, UP, V2,
};
use crate::test_util::raw;
use crate::vm::dev_gate_tests::FakeDev;
use crate::vm::gate_tests::AGENT;
use crate::vm::placement_tests::FakePlacement;
use crate::vm::route_select::Route;
use crate::vm::GateMode;

const DOCS: &str = "user.docs";
const ALL: &str = "user.all";

fn route(handle: &str, agents: &[&str]) -> Route {
    Route {
        handle: handle.into(),
        prefixes: Vec::new(),
        agents: agents.iter().map(|a| (*a).to_owned()).collect(),
        unscoped_default: false,
        respect_existing_auth: false,
        ask_each_time: false,
    }
}

fn agent_preamble(agent: &str) -> String {
    format!("{V2}MAGNET-AGENT {agent}\r\n")
}

fn get() -> String {
    format!("GET / HTTP/1.1\r\nHost: {UP}\r\nConnection: close\r\n\r\n")
}

/// A rig whose Guard answers `placement`, with `routes` stored for the host.
async fn rig_placed(
    placement: Result<bool, Code>,
    routes: Vec<Route>,
) -> (Rig, Arc<FakePlacement>) {
    let fake = FakePlacement::new(placement);
    let gate = fake.gate();
    let store = store_pinned_to(Some(UP));
    store.routes.lock().unwrap().insert(UP.into(), routes);
    let r = rig_with(default_reply(), store, move |c| {
        c.vm.gate_mode = GateMode::Shadow;
        c.vm.attach_placement(gate);
    })
    .await;
    (r, fake)
}

#[tokio::test]
async fn an_agent_not_placed_on_the_vm_gets_no_only_this_agent_secret() {
    let (r, fake) = rig_placed(Ok(false), vec![route(DOCS, &[AGENT])]).await;
    assert_opaque(&r, &agent_preamble(AGENT)).await;
    let asked = fake.asked.lock().unwrap().clone();
    assert_eq!(asked, [("u1".into(), AGENT.into(), "VM01".into())]);
    assert_lacks(&seen(&r.log).concat(), &["fake-user.docs"]);
}

#[tokio::test]
async fn an_agent_placed_on_the_vm_keeps_its_only_this_agent_secret() {
    let (r, _) = rig_placed(Ok(true), vec![route(DOCS, &[AGENT])]).await;
    let text = through(r.vm, &agent_preamble(AGENT), &r.proxy_root, &get()).await;
    assert_status(&text, 200);
    assert_has(&seen(&r.log)[0], "authorization: bearer fake-user.docs");
}

#[tokio::test]
async fn with_the_development_rules_an_unplaced_agent_is_refused_and_gets_no_secret() {
    let fake = FakePlacement::new(Ok(false));
    let gate = fake.gate();
    let dev = FakeDev::new(Ok(DevEgressMode::None));
    let store = store_pinned_to(Some(UP));
    let routes = vec![route(DOCS, &[AGENT]), route(ALL, &[])];
    store.routes.lock().unwrap().insert(UP.into(), routes);
    let r = rig_with(default_reply(), store, move |c| {
        c.vm.gate_mode = GateMode::Shadow;
        c.vm.attach_dev_gate(Arc::new(dev.gate()));
        c.vm.attach_placement(gate);
    })
    .await;
    let preamble = agent_preamble(AGENT);
    let (_, head) = crate::proxy::vm_intercept_tests::connect(r.vm, &preamble).await;
    assert_status(&head, 403);
    let connect = format!(
        "{preamble}CONNECT {UP}:443 HTTP/1.1\r\nHost: {UP}:443\r\nConnection: close\r\n\r\n"
    );
    assert_has(
        &raw(r.vm, &connect).await.1,
        r#"{"reason":"no_agent_identity"}"#,
    );
    assert_eq!(r.store.index_reads.load(Ordering::SeqCst), 0);
    assert!(r.log.lock().unwrap().is_empty(), "nothing reached upstream");
}

#[tokio::test]
async fn root_on_the_shared_vm_withholds_only_this_agent_secrets_but_not_all_agents_ones() {
    let routes = vec![route(DOCS, &[AGENT]), route(ALL, &[])];
    let (r, fake) = rig_placed(Ok(true), routes).await;
    fake.say_attached(false);
    let text = through(r.vm, &agent_preamble(AGENT), &r.proxy_root, &get()).await;
    assert_status(&text, 200);
    let up = &seen(&r.log)[0];
    assert_has(up, "authorization: bearer fake-user.all");
    assert_lacks(up, &["fake-user.docs"]);
}

#[tokio::test]
async fn root_on_the_shared_vm_leaves_an_attached_only_host_as_an_opaque_tunnel() {
    let (r, fake) = rig_placed(Ok(true), vec![route(DOCS, &[AGENT])]).await;
    fake.say_attached(false);
    assert_opaque(&r, &agent_preamble(AGENT)).await;
    assert_lacks(&seen(&r.log).concat(), &["fake-user.docs"]);
}

#[tokio::test]
async fn an_unreadable_placement_drops_the_claim_too() {
    for code in [Code::Unavailable, Code::NotFound, Code::Internal] {
        let (r, _) = rig_placed(Err(code), vec![route(DOCS, &[AGENT])]).await;
        assert_opaque(&r, &agent_preamble(AGENT)).await;
    }
}

#[tokio::test]
async fn a_line_without_an_agent_and_system_traffic_make_no_placement_call() {
    let (r, fake) = rig_placed(Ok(false), vec![route(ALL, &[])]).await;
    assert_status(&intercepted(&r, &get()).await, 200);
    let system = format!("{V2}MAGNET-AGENT system\r\n");
    let _ = through(r.vm, &system, &r.proxy_root, &get()).await;
    assert!(fake.asked.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_v1_connection_without_an_owner_makes_no_placement_call() {
    let (r, fake) = rig_placed(Ok(true), vec![route(DOCS, &[AGENT])]).await;
    let v1 = format!("MAGNET-VM 1 VM01\r\nMAGNET-AGENT {AGENT}\r\n");
    assert_opaque(&r, &v1).await;
    assert!(fake.asked.lock().unwrap().is_empty());
}

#[tokio::test]
async fn without_a_placement_check_the_named_agent_stands() {
    let store = store_pinned_to(Some(UP));
    store
        .routes
        .lock()
        .unwrap()
        .insert(UP.into(), vec![route(DOCS, &[AGENT])]);
    let r = rig_with(default_reply(), store, |_| {}).await;
    let text = through(r.vm, &agent_preamble(AGENT), &r.proxy_root, &get()).await;
    assert_status(&text, 200);
    assert_has(&seen(&r.log)[0], "authorization: bearer fake-user.docs");
}

/// The socket-free core of the same rule: what `confirm_agent` leaves of a head.
mod confirm {
    use tonic::Code;

    use crate::proxy::vm_serve::confirm_agent;
    use crate::vm::gate_tests::AGENT;
    use crate::vm::placement_tests::FakePlacement;
    use crate::vm::preamble::VmHead;
    use crate::vm::{GateMode, VmConfig};

    fn head(user: Option<&str>, agent: Option<&str>, system: bool) -> VmHead {
        VmHead {
            vm_id: "VM01".into(),
            user_id: user.map(Into::into),
            agent_id: agent.map(Into::into),
            system,
            nocred: false,
            attached_secrets: true,
            shared_root: false,
            placement_failure: None,
        }
    }

    fn config(fake: &std::sync::Arc<FakePlacement>) -> VmConfig {
        let mut c = VmConfig::from_vars(|_| None).unwrap();
        c.gate_mode = GateMode::Shadow;
        c.attach_placement(fake.gate());
        c
    }

    #[tokio::test(start_paused = true)]
    async fn a_request_naming_an_agent_not_on_the_vm_loses_the_agent() {
        let fake = FakePlacement::new(Ok(false));
        let out = confirm_agent(&config(&fake), head(Some("u1"), Some(AGENT), false)).await;
        assert_eq!(
            out.agent_id, None,
            "no identity: no attached secret, no approvals"
        );
        assert_eq!(
            out.user_id.as_deref(),
            Some("u1"),
            "the VM's owner is not touched"
        );
        let asked = fake.asked.lock().unwrap().clone();
        assert_eq!(asked, [("u1".into(), AGENT.into(), "VM01".into())]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_placed_agent_where_root_can_act_as_a_sibling_keeps_the_agent_but_not_its_secrets() {
        let fake = FakePlacement::new(Ok(true));
        fake.say_attached(false);
        let out = confirm_agent(&config(&fake), head(Some("u1"), Some(AGENT), false)).await;
        assert_eq!(
            out.agent_id.as_deref(),
            Some(AGENT),
            "approvals still apply"
        );
        assert!(!out.attached_secrets);
        let fake = FakePlacement::new(Ok(true));
        let out = confirm_agent(&config(&fake), head(Some("u1"), Some(AGENT), false)).await;
        assert!(out.attached_secrets);
    }

    #[tokio::test(start_paused = true)]
    async fn a_placed_agent_keeps_the_agent() {
        let fake = FakePlacement::new(Ok(true));
        let out = confirm_agent(&config(&fake), head(Some("u1"), Some(AGENT), false)).await;
        assert_eq!(out.agent_id.as_deref(), Some(AGENT));
    }

    #[tokio::test(start_paused = true)]
    async fn an_unreadable_answer_and_a_claim_without_an_owner_lose_the_agent() {
        for code in [Code::Unavailable, Code::NotFound, Code::Internal] {
            let fake = FakePlacement::new(Err(code));
            let out = confirm_agent(&config(&fake), head(Some("u1"), Some(AGENT), false)).await;
            assert_eq!(out.agent_id, None, "{code:?}");
            assert!(
                out.placement_failure.is_some(),
                "refused as an outage: {code:?}"
            );
        }
        let fake = FakePlacement::new(Ok(true));
        let out = confirm_agent(&config(&fake), head(None, Some(AGENT), false)).await;
        assert_eq!(out.agent_id, None, "v1 names no owner to check against");
        assert_eq!(out.placement_failure, None, "v1: served as no agent");
        assert!(fake.asked.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_definite_not_placed_drops_the_agent_without_the_outage_mark() {
        let fake = FakePlacement::new(Ok(false));
        let out = confirm_agent(&config(&fake), head(Some("u1"), Some(AGENT), false)).await;
        assert_eq!(out.agent_id, None);
        assert_eq!(out.placement_failure, None);
        let fake = FakePlacement::new(Ok(true));
        let out = confirm_agent(&config(&fake), head(Some("u1"), Some(AGENT), false)).await;
        assert_eq!(out.placement_failure, None);
    }

    #[tokio::test(start_paused = true)]
    async fn no_agent_line_and_system_traffic_are_not_asked_about() {
        let fake = FakePlacement::new(Ok(false));
        let c = config(&fake);
        let none = confirm_agent(&c, head(Some("u1"), None, false)).await;
        let system = confirm_agent(&c, head(Some("u1"), None, true)).await;
        assert!(system.system && none.agent_id.is_none());
        assert!(fake.asked.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn with_no_placement_check_configured_the_claim_stands() {
        let off = VmConfig::from_vars(|_| None).unwrap();
        let out = confirm_agent(&off, head(Some("u1"), Some(AGENT), false)).await;
        assert_eq!(out.agent_id.as_deref(), Some(AGENT));
        // Gate mode off drops a gate handed to it, as the binary does without a Guard URL.
        let fake = FakePlacement::new(Ok(false));
        let mut c = VmConfig::from_vars(|_| None).unwrap();
        c.attach_placement(fake.gate());
        assert!(c.placement.is_none());
    }
}

/// #900 part B, socket-free: the per-request decision of an open connection.
mod per_request {
    use std::time::Duration;

    use tonic::Code;

    use crate::proxy::vm_intercept::attached_for_request;
    use crate::vm::gate_tests::AGENT;
    use crate::vm::placement::ATTACHED_TTL;
    use crate::vm::placement_tests::FakePlacement;
    use crate::vm::route_select::{select, Route};

    const HOST: &str = "api.example.test";

    fn route(handle: &str, agents: &[&str]) -> Route {
        Route {
            handle: handle.into(),
            prefixes: Vec::new(),
            agents: agents.iter().map(|a| (*a).to_owned()).collect(),
            unscoped_default: false,
            respect_existing_auth: false,
            ask_each_time: false,
        }
    }

    /// The handle `select` picks for the agent when `attached`.
    fn picked(routes: &[Route], attached: bool) -> Option<String> {
        let agent = attached.then_some(AGENT);
        select(routes, agent, false, HOST, "/").map(|s| s.route.handle.clone())
    }

    #[tokio::test(start_paused = true)]
    async fn an_open_connection_loses_attached_secrets_when_the_guard_turns_them_off() {
        let fake = FakePlacement::new(Ok(true));
        let gate = fake.gate();
        let routes = [route("user.docs", &[AGENT]), route("user.all", &[])];
        let ask = || attached_for_request(Some(&gate), true, ("u1", "VM01"), Some(AGENT));
        assert!(ask().await);
        assert_eq!(picked(&routes, true).as_deref(), Some("user.docs"));
        fake.say_attached(false);
        tokio::time::sleep(ATTACHED_TTL + Duration::from_millis(1)).await;
        let now = ask().await;
        assert!(
            !now,
            "the next request asks again once the short TTL has passed"
        );
        assert_eq!(picked(&routes, now).as_deref(), Some("user.all"));
        assert_eq!(picked(&routes[..1], now), None, "attached-only: no route");
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_check_a_move_and_a_connection_that_opened_without_rights_say_no() {
        let routes = [route("user.docs", &[AGENT])];
        for code in [Code::Unavailable, Code::Internal, Code::NotFound] {
            let fake = FakePlacement::new(Err(code));
            let gate = fake.gate();
            let got = attached_for_request(Some(&gate), true, ("u1", "VM01"), Some(AGENT)).await;
            assert!(!got, "{code:?}");
            assert_eq!(picked(&routes, got), None);
        }
        let moved = FakePlacement::new(Ok(false));
        let moved_gate = moved.gate();
        let got = attached_for_request(Some(&moved_gate), true, ("u1", "VM01"), Some(AGENT));
        assert!(!got.await, "no longer placed");
        let fake = FakePlacement::new(Ok(true));
        let gate = fake.gate();
        let at_open = attached_for_request(Some(&gate), false, ("u1", "VM01"), Some(AGENT));
        assert!(!at_open.await, "once false it stays false");
        assert_eq!(fake.calls(), 0, "and costs no Guard call");
    }

    #[tokio::test(start_paused = true)]
    async fn no_agent_and_no_placement_check_keep_the_connections_own_value() {
        let fake = FakePlacement::new(Ok(false));
        let gate = fake.gate();
        assert!(attached_for_request(None, true, ("u1", "VM01"), Some(AGENT)).await);
        assert!(attached_for_request(Some(&gate), true, ("u1", "VM01"), None).await);
        assert!(!attached_for_request(None, false, ("u1", "VM01"), Some(AGENT)).await);
        assert_eq!(fake.calls(), 0);
    }
}

#[tokio::test]
async fn root_turned_on_while_a_connection_is_open_withholds_the_secret_from_its_next_request() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let routes = vec![route(DOCS, &[AGENT]), route(ALL, &[])];
    let (r, fake) = rig_placed(Ok(true), routes).await;
    let (s, head) = crate::proxy::vm_intercept_tests::connect(r.vm, &agent_preamble(AGENT)).await;
    assert_status(&head, 200);
    let mut tls = crate::proxy::vm_intercept_tests::tls_over(s, &r.proxy_root).await;
    let keep_alive = format!("GET / HTTP/1.1\r\nHost: {UP}\r\n\r\n");
    for want in ["fake-user.docs", "fake-user.all"] {
        tls.write_all(keep_alive.as_bytes()).await.unwrap();
        let mut got = Vec::new();
        while !got.ends_with(b"\r\n\r\nok") {
            let mut buf = [0u8; 512];
            let n = tls.read(&mut buf).await.unwrap();
            assert!(n > 0, "connection closed early: {got:?}");
            got.extend_from_slice(&buf[..n]);
        }
        let up = seen(&r.log).last().unwrap().clone();
        assert_has(&up, format!("authorization: bearer {want}"));
        if want == "fake-user.all" {
            assert_lacks(&up, &["fake-user.docs"]);
        }
        if want == "fake-user.docs" {
            fake.say_attached(false);
            let wait = crate::vm::placement::ATTACHED_TTL + std::time::Duration::from_millis(100);
            tokio::time::sleep(wait).await;
        }
    }
}
