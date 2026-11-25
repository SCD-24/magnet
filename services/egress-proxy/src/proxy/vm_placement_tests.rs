//! #900: the agent a connection names must be placed on the connection's VM. A root agent writes
//! the agent line itself, so an agent the Guard does not place there keeps no identity: it gets no
//! secret attached to the agent it named, only the all-agents ones.

use std::sync::Arc;

use tonic::Code;

use crate::proxy::vm_intercept_tests::{
    assert_has, assert_lacks, assert_opaque, assert_status, default_reply, intercepted, rig_with,
    seen, store_pinned_to, through, Rig, UP, V2,
};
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
async fn an_unplaced_agent_is_served_as_having_no_agent_so_all_agents_secrets_still_apply() {
    let routes = vec![route(DOCS, &[AGENT]), route(ALL, &[])];
    let (r, _) = rig_placed(Ok(false), routes).await;
    let text = through(r.vm, &agent_preamble(AGENT), &r.proxy_root, &get()).await;
    assert_status(&text, 200);
    let up = &seen(&r.log)[0];
    assert_has(up, "authorization: bearer fake-user.all");
    assert_lacks(up, &["fake-user.docs"]);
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
        }
        let fake = FakePlacement::new(Ok(true));
        let out = confirm_agent(&config(&fake), head(None, Some(AGENT), false)).await;
        assert_eq!(out.agent_id, None, "v1 names no owner to check against");
        assert!(fake.asked.lock().unwrap().is_empty());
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
