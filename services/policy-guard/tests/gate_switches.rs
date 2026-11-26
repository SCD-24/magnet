//! `SetAgentOverride`, `SetSkipAll` and `GetGateSwitches`: Platform API only, the user from the
//! relayed OIDC token, step-up to turn skip-all on, audit rows, and grants cleared on turning off.
//! `GetGateMode` is the one read here that is not the Platform API's: agent SVIDs only, no user.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::Arc;

use common::gate::{Fixture, CONNECTOR_HOST, STEP_UP_TOKEN, TOKEN, TTL_SECS};
use common::settings::settings_refusals;
use common::{lazy_store, new_id, Harness};
use guard_proto::guard::v1::policy_guard_client::PolicyGuardClient;
use guard_proto::guard::v1::{
    GetGateModeRequest, GetGateSwitchesRequest, SetAgentOverrideRequest, SetAgentSkipAllRequest,
    SetSkipAllRequest,
};
use policy_guard::api::{
    get_gate_switches, set_agent_override, set_agent_skip_all, set_skip_all, Guard,
};
use policy_guard::config::GateMode;
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::{Code, Status};

const EVENT_SKIP_ALL: &str = "policy.skip_all_changed";
const EVENT_OVERRIDE: &str = "policy.agent_override_changed";
const EVENT_AGENT_SKIP_ALL: &str = "policy.agent_skip_all_changed";

fn assert_status(err: &Status, code: Code, message: &str) {
    assert_eq!((err.code(), err.message()), (code, message));
}

fn mtls(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

/// Serves the guard over mTLS and returns its port.
async fn serve(ca: &TestCa, h: Harness) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(mtls(ca, "spiffe://magnet.local/policy-guard").server_tls())
        .unwrap()
        .add_service(Guard::new(Arc::new(h.deps)).into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    port
}

async fn client_as(ca: &TestCa, port: u16, uri: &str) -> PolicyGuardClient<Channel> {
    let endpoint = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(mtls(ca, uri).client_tls(TEST_DNS_NAME))
        .unwrap();
    PolicyGuardClient::new(endpoint.connect().await.unwrap())
}

/// The refusal of each switch and settings RPC for `uri`, all of which carry a token the fake `IdP` calls
/// invalid, so a caller let through is answered `invalid_token` instead.
async fn refusals(ca: &TestCa, port: u16, uri: &str) -> Vec<Status> {
    let mut client = client_as(ca, port, uri).await;
    let token = "bad".to_string();
    let over = client
        .set_agent_override(SetAgentOverrideRequest {
            user_oidc_token: token.clone(),
            agent_id: new_id(),
            enabled: true,
        })
        .await;
    let agent_skip = client
        .set_agent_skip_all(SetAgentSkipAllRequest {
            user_oidc_token: token.clone(),
            agent_id: new_id(),
            enabled: true,
        })
        .await;
    let skip = client
        .set_skip_all(SetSkipAllRequest {
            user_oidc_token: token.clone(),
            enabled: true,
        })
        .await;
    let read = client
        .get_gate_switches(GetGateSwitchesRequest {
            user_oidc_token: token,
        })
        .await;
    let mut all = vec![over.unwrap_err(), agent_skip.unwrap_err()];
    all.extend([skip.unwrap_err(), read.unwrap_err()]);
    all.extend(settings_refusals(&mut client, "bad").await);
    all
}

#[tokio::test]
async fn only_the_platform_api_may_call() {
    let ca = TestCa::new();
    let port = serve(&ca, Harness::new(lazy_store())).await;
    let agent_svid = format!("spiffe://magnet.local/agent/{}", new_id());
    for uri in [
        agent_svid.as_str(),
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/egress-proxy",
        "spiffe://magnet.local/channel-gateway",
    ] {
        for err in refusals(&ca, port, uri).await {
            assert_status(&err, Code::PermissionDenied, "caller_not_allowed");
        }
    }
    for err in refusals(&ca, port, "spiffe://magnet.local/platform-api").await {
        assert_status(&err, Code::Unauthenticated, "invalid_token");
    }
}

#[tokio::test]
async fn an_agent_svid_reads_the_gate_mode_the_guard_runs_in() {
    let ca = TestCa::new();
    for mode in [GateMode::Off, GateMode::Shadow, GateMode::Enforce] {
        let mut h = Harness::new(lazy_store());
        h.deps.gate_mode = mode;
        let port = serve(&ca, h).await;
        let agent_svid = format!("spiffe://magnet.local/agent/{}", new_id());
        let mut client = client_as(&ca, port, &agent_svid).await;
        let read = client.get_gate_mode(GetGateModeRequest {}).await.unwrap();
        assert_eq!(read.into_inner().gate_mode, mode.as_str());
    }
}

#[tokio::test]
async fn only_agent_svids_may_read_the_gate_mode() {
    let ca = TestCa::new();
    let port = serve(&ca, Harness::new(lazy_store())).await;
    for uri in [
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/egress-proxy",
        "spiffe://magnet.local/channel-gateway",
        "spiffe://magnet.local/agent/not-a-ulid",
    ] {
        let mut client = client_as(&ca, port, uri).await;
        let err = client
            .get_gate_mode(GetGateModeRequest {})
            .await
            .unwrap_err();
        assert_status(&err, Code::PermissionDenied, "caller_not_allowed");
    }
}

/// The refusal of each RPC, called directly, for `token`.
async fn refusals_of_token(h: &Harness, token: &str) -> [Status; 4] {
    let user_oidc_token = token.to_string();
    let skip = SetSkipAllRequest {
        user_oidc_token: user_oidc_token.clone(),
        enabled: false,
    };
    let over = SetAgentOverrideRequest {
        user_oidc_token: user_oidc_token.clone(),
        agent_id: new_id(),
        enabled: false,
    };
    let agent_skip = SetAgentSkipAllRequest {
        user_oidc_token: user_oidc_token.clone(),
        agent_id: new_id(),
        enabled: false,
    };
    let read = GetGateSwitchesRequest { user_oidc_token };
    [
        set_skip_all(&h.deps, skip).await.unwrap_err(),
        set_agent_override(&h.deps, over).await.unwrap_err(),
        set_agent_skip_all(&h.deps, agent_skip).await.unwrap_err(),
        get_gate_switches(&h.deps, read).await.unwrap_err(),
    ]
}

#[tokio::test]
async fn an_invalid_absent_or_unknown_token_is_refused() {
    let h = Harness::new(lazy_store());
    for (token, code, message) in [
        ("bad", Code::Unauthenticated, "invalid_token"),
        ("", Code::PermissionDenied, "unknown_user"),
        ("mallory", Code::PermissionDenied, "unknown_user"),
    ] {
        for err in refusals_of_token(&h, token).await {
            assert_status(&err, code, message);
        }
    }
}

#[tokio::test]
async fn another_users_agent_and_a_bad_agent_id_are_refused() {
    let h = Harness::new(lazy_store());
    h.users.link(TOKEN, &new_id());
    let foreign = new_id();
    let not_owned = &h.principals.not_owned;
    not_owned.lock().unwrap().insert(foreign.clone());
    let set = |agent_id: String| {
        let req = SetAgentOverrideRequest {
            user_oidc_token: STEP_UP_TOKEN.into(),
            agent_id,
            enabled: true,
        };
        set_agent_override(&h.deps, req)
    };
    let err = set(foreign).await.unwrap_err();
    assert_status(&err, Code::NotFound, "agent_not_found");
    let err = set("not-a-ulid".into()).await.unwrap_err();
    assert_status(&err, Code::InvalidArgument, "agent_id_must_be_ulid");
    *h.principals.outage.lock().unwrap() = true;
    let err = set(new_id()).await.unwrap_err();
    assert_status(&err, Code::Unavailable, "dependency_unavailable");
}

#[tokio::test]
async fn turning_skip_all_on_needs_a_step_up_and_turning_it_off_does_not() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let err = f.set_skip_all(TOKEN, true).await.unwrap_err();
    assert_status(&err, Code::FailedPrecondition, "step_up_required");
    assert!(!f.switches(TOKEN).await.unwrap().skip_all);
    assert!(f.set_skip_all(STEP_UP_TOKEN, true).await.unwrap());
    assert!(f.switches(TOKEN).await.unwrap().skip_all);
    assert!(!f.set_skip_all(TOKEN, false).await.unwrap());
    assert!(!f.switches(TOKEN).await.unwrap().skip_all);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn both_switches_read_off_until_set_and_the_read_names_the_agents() {
    let Some(f) = Fixture::new(GateMode::Off).await else {
        return;
    };
    let none = f.switches(TOKEN).await.unwrap();
    assert!(!none.skip_all);
    assert_eq!(none.override_agent_ids.len(), 0);
    f.override_on().await;
    let sibling = f.seed.sibling().await.agent;
    assert!(f.set_override(STEP_UP_TOKEN, &sibling, true).await.unwrap());
    assert!(!f.set_override(TOKEN, &sibling, false).await.unwrap());
    let on = f.switches(TOKEN).await.unwrap();
    assert_eq!(on.override_agent_ids, std::slice::from_ref(&f.seed.agent));
    f.seed.cleanup().await;
}

#[tokio::test]
async fn another_users_switches_are_invisible() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let Some(other) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.skip_all_on().await;
    f.override_on().await;
    let seen = other.switches(TOKEN).await.unwrap();
    assert!(!seen.skip_all);
    assert_eq!(seen.override_agent_ids.len(), 0);
    assert_eq!(other.seed.count_rows("policy.user_skip_all").await, 0);
    assert_eq!(other.seed.count_rows("policy.agent_gate_override").await, 0);
    assert_eq!(f.seed.count_rows("policy.user_skip_all").await, 1);
    assert_eq!(f.seed.count_rows("policy.agent_gate_override").await, 1);
    f.seed.cleanup().await;
    other.seed.cleanup().await;
}

#[tokio::test]
async fn turning_skip_all_off_clears_the_users_grants_and_only_theirs() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let Some(other) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let sibling = f.seed.sibling().await.agent;
    f.skip_all_on().await;
    for agent in [f.seed.agent.as_str(), sibling.as_str()] {
        f.grant(agent, &f.run, CONNECTOR_HOST, TTL_SECS).await;
    }
    other
        .grant(&other.seed.agent, &other.run, CONNECTOR_HOST, TTL_SECS)
        .await;
    assert!(!f.set_skip_all(TOKEN, false).await.unwrap());
    assert_eq!(f.seed.count_rows("policy.run_grant").await, 0);
    assert_eq!(other.seed.count_rows("policy.run_grant").await, 1);
    f.seed.cleanup().await;
    other.seed.cleanup().await;
}

#[tokio::test]
async fn turning_an_override_off_clears_that_agents_grants_and_only_its() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let sibling = f.seed.sibling().await.agent;
    f.override_on().await;
    for agent in [f.seed.agent.as_str(), sibling.as_str()] {
        f.grant(agent, &f.run, CONNECTOR_HOST, TTL_SECS).await;
    }
    let agent = f.seed.agent.clone();
    assert!(!f.set_override(TOKEN, &agent, false).await.unwrap());
    assert_eq!(f.grants(&agent, &f.run).await.len(), 0);
    assert_eq!(f.grants(&sibling, &f.run).await, [CONNECTOR_HOST]);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_repeated_off_keeps_grants_a_switch_never_held_and_writes_no_event() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    f.grant(&agent, &f.run, CONNECTOR_HOST, TTL_SECS).await;
    assert!(!f.set_skip_all(TOKEN, false).await.unwrap());
    assert!(!f.set_override(TOKEN, &agent, false).await.unwrap());
    assert_eq!(f.grants(&agent, &f.run).await, [CONNECTOR_HOST]);
    assert_eq!(f.switch_events(EVENT_SKIP_ALL).await.len(), 0);
    assert_eq!(f.switch_events(EVENT_OVERRIDE).await.len(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn each_change_appends_an_event_saying_who_and_what() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let (user, agent) = (f.seed.user.clone(), f.seed.agent.clone());
    f.grant(&agent, &f.run, CONNECTOR_HOST, TTL_SECS).await;
    f.skip_all_on().await;
    f.skip_all_on().await;
    assert!(!f.set_skip_all(TOKEN, false).await.unwrap());
    let skip = f.switch_events(EVENT_SKIP_ALL).await;
    assert_eq!(skip.len(), 2, "a repeat of on is no change: {skip:?}");
    assert_eq!(skip[0].0, None);
    assert_eq!(skip[0].1["enabled"], true);
    assert_eq!(skip[0].1["changed_by"], user.as_str());
    assert_eq!(skip[1].1["enabled"], false);
    assert_eq!(skip[1].1["grants_cleared"], 1);
    f.override_on().await;
    let over = f.switch_events(EVENT_OVERRIDE).await;
    assert_eq!(over.len(), 1);
    assert_eq!(over[0].0.as_deref(), Some(agent.as_str()));
    assert_eq!(over[0].1["enabled"], true);
    assert_eq!(over[0].1["agent_id"], agent.as_str());
    assert_eq!(over[0].1["changed_by"], user.as_str());
    f.seed.cleanup().await;
}

#[tokio::test]
async fn another_users_agent_and_a_bad_agent_id_are_refused_for_an_agent_skip_all() {
    let h = Harness::new(lazy_store());
    h.users.link(TOKEN, &new_id());
    let foreign = new_id();
    h.principals
        .not_owned
        .lock()
        .unwrap()
        .insert(foreign.clone());
    let set = |agent_id: String| {
        let req = SetAgentSkipAllRequest {
            user_oidc_token: STEP_UP_TOKEN.into(),
            agent_id,
            enabled: true,
        };
        set_agent_skip_all(&h.deps, req)
    };
    let err = set(foreign).await.unwrap_err();
    assert_status(&err, Code::NotFound, "agent_not_found");
    let err = set("not-a-ulid".into()).await.unwrap_err();
    assert_status(&err, Code::InvalidArgument, "agent_id_must_be_ulid");
}

#[tokio::test]
async fn an_override_on_needs_a_step_up_and_off_does_not() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    let err = f.set_override(TOKEN, &agent, true).await.unwrap_err();
    assert_status(&err, Code::FailedPrecondition, "step_up_required");
    assert_eq!(f.switches(TOKEN).await.unwrap().override_agent_ids.len(), 0);
    assert_eq!(f.seed.count_rows("policy.agent_gate_override").await, 0);
    assert_eq!(f.switch_events(EVENT_OVERRIDE).await.len(), 0);
    f.override_on().await;
    let on = f.switches(TOKEN).await.unwrap();
    assert_eq!(on.override_agent_ids, std::slice::from_ref(&agent));
    assert!(!f.set_override(TOKEN, &agent, false).await.unwrap());
    assert_eq!(f.switches(TOKEN).await.unwrap().override_agent_ids.len(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_agent_skip_all_on_needs_a_step_up_and_off_does_not() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    let err = f.set_agent_skip_all(TOKEN, &agent, true).await.unwrap_err();
    assert_status(&err, Code::FailedPrecondition, "step_up_required");
    assert_eq!(f.switches(TOKEN).await.unwrap().skip_all_agent_ids.len(), 0);
    f.agent_skip_all_on().await;
    let on = f.switches(TOKEN).await.unwrap();
    assert_eq!(on.skip_all_agent_ids, std::slice::from_ref(&agent));
    assert!(!on.skip_all, "the user's own switch stays off");
    assert!(!f.set_agent_skip_all(TOKEN, &agent, false).await.unwrap());
    assert_eq!(f.switches(TOKEN).await.unwrap().skip_all_agent_ids.len(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn another_users_agent_skip_all_is_invisible() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let Some(other) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.agent_skip_all_on().await;
    assert_eq!(f.switches(TOKEN).await.unwrap().skip_all_agent_ids.len(), 1);
    assert_eq!(
        other
            .switches(TOKEN)
            .await
            .unwrap()
            .skip_all_agent_ids
            .len(),
        0
    );
    f.seed.cleanup().await;
    other.seed.cleanup().await;
}

#[tokio::test]
async fn turning_an_agent_skip_all_off_clears_that_agents_grants_and_only_its() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let sibling = f.seed.sibling().await.agent;
    f.agent_skip_all_on().await;
    for agent in [f.seed.agent.as_str(), sibling.as_str()] {
        f.grant(agent, &f.run, CONNECTOR_HOST, TTL_SECS).await;
    }
    let agent = f.seed.agent.clone();
    assert!(!f.set_agent_skip_all(TOKEN, &agent, false).await.unwrap());
    assert_eq!(f.grants(&agent, &f.run).await.len(), 0);
    assert_eq!(f.grants(&sibling, &f.run).await, [CONNECTOR_HOST]);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_agent_skip_all_change_appends_an_event_and_a_repeat_writes_none() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let (user, agent) = (f.seed.user.clone(), f.seed.agent.clone());
    assert!(!f.set_agent_skip_all(TOKEN, &agent, false).await.unwrap());
    assert_eq!(f.switch_events(EVENT_AGENT_SKIP_ALL).await.len(), 0);
    f.grant(&agent, &f.run, CONNECTOR_HOST, TTL_SECS).await;
    f.agent_skip_all_on().await;
    f.agent_skip_all_on().await;
    assert!(!f.set_agent_skip_all(TOKEN, &agent, false).await.unwrap());
    assert!(!f.set_agent_skip_all(TOKEN, &agent, false).await.unwrap());
    let events = f.switch_events(EVENT_AGENT_SKIP_ALL).await;
    assert_eq!(events.len(), 2, "repeats are no change: {events:?}");
    assert_eq!(events[0].0.as_deref(), Some(agent.as_str()));
    assert_eq!(events[0].1["enabled"], true);
    assert_eq!(events[0].1["agent_id"], agent.as_str());
    assert_eq!(events[0].1["changed_by"], user.as_str());
    assert_eq!(events[1].1["enabled"], false);
    assert_eq!(events[1].1["grants_cleared"], 1);
    f.seed.cleanup().await;
}
