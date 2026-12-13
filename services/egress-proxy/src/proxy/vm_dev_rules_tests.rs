//! Development rules through the VM listener against a fake development gate:
//! which connections are ruled, tunnelled or refused, and the API host's reads.
//! Git-host requests are in `vm_dev_rules_push_tests`.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use guard_proto::guard::v1::{DevEgressMode, RefUpdate};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tonic::Code;

use super::vm_intercept_tests::{
    assert_has, assert_lacks, assert_opaque, assert_status, rig_cfg, seen, through, Rig,
    FAKE_SECRET_LOWER, SPOOFY_GET, UP,
};
use super::ProxyConfig;
use crate::decision::{ReasonCode, DEV_GATE_UNAVAILABLE};
use crate::test_util::raw;
use crate::vm::dev_gate::{DevGate, DevMode};
use crate::vm::dev_gate_tests::FakeDev;
use crate::vm::gate::{EnforceGate, Who};
use crate::vm::gate_tests::{FakeGuard, Reply, ALLOW, USER_CONTROL};
use crate::vm::ports::PortPolicy;
use crate::vm::GateMode;

/// A gated agent of user `u1`.
pub(super) const GATED: &str = "MAGNET-VM 2 VM01 u1\r\nMAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAW\r\n";
/// Root system traffic of a VM whose owner has secrets.
const OWNER_SYSTEM: &str = "MAGNET-VM 2 VM01 u1\r\nMAGNET-AGENT system\r\n";
/// Root system traffic of a VM of a user, named by a ULID as the host relay names it.
pub(super) const SYSTEM: &str =
    "MAGNET-VM 2 VM01 01ARZ3NDEKTSV4RRFFQ69G5FAV\r\nMAGNET-AGENT system\r\n";
/// The owner [`SYSTEM`] names.
const SYSTEM_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
/// Root system traffic of a version 1 VM: it names no owner.
pub(super) const V1_SYSTEM: &str = "MAGNET-VM 1 VM01\r\nMAGNET-AGENT system\r\n";
/// A connection of a VM whose owner has secrets, with no agent line.
const NO_AGENT: &str = "MAGNET-VM 2 VM01 u1\r\n";
/// A version 1 connection: it names no owner, so its agent claim is not kept.
const V1_AGENT: &str = "MAGNET-VM 1 VM01\r\nMAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAW\r\n";
/// A public IP literal; nothing here ever dials it.
const LITERAL: &str = "93.184.216.34";

/// Answers as scripted and records what it is asked.
#[derive(Debug)]
pub(super) struct FakeDevGate {
    mode: Mutex<Result<DevMode, ReasonCode>>,
    push: Mutex<Result<(), ReasonCode>>,
    modes: AtomicUsize,
    /// Path and updates of each push the gate was asked about.
    pub(super) pushes: Mutex<Vec<(String, Vec<RefUpdate>)>>,
}

impl FakeDevGate {
    pub(super) fn new(mode: Result<DevMode, ReasonCode>) -> Arc<Self> {
        Arc::new(Self {
            mode: Mutex::new(mode),
            push: Mutex::new(Ok(())),
            modes: AtomicUsize::new(0),
            pushes: Mutex::default(),
        })
    }

    pub(super) fn answer_push(&self, answer: Result<(), ReasonCode>) {
        *self.push.lock().unwrap() = answer;
    }

    fn set_mode(&self, mode: Result<DevMode, ReasonCode>) {
        *self.mode.lock().unwrap() = mode;
    }

    fn modes(&self) -> usize {
        self.modes.load(Ordering::SeqCst)
    }

    pub(super) fn push_count(&self) -> usize {
        self.pushes.lock().unwrap().len()
    }
}

#[tonic::async_trait]
impl DevGate for FakeDevGate {
    async fn mode(&self, _: &Who<'_>, _: &str) -> Result<DevMode, ReasonCode> {
        self.modes.fetch_add(1, Ordering::SeqCst);
        *self.mode.lock().unwrap()
    }

    async fn check_push(
        &self,
        _: &Who<'_>,
        _: &str,
        path: &str,
        updates: &[RefUpdate],
    ) -> Result<(), ReasonCode> {
        let asked = (path.to_owned(), updates.to_vec());
        self.pushes.lock().unwrap().push(asked);
        *self.push.lock().unwrap()
    }

    async fn check_registry_host(&self, _: &str, _: &Who<'_>, _: &str) -> bool {
        false
    }
}

/// The interception rig with the fake gate attached as the binary attaches its
/// Guard client: with `guard` the mode is `shadow` (no shadow checker, so the
/// request path is as in `off`), without it the mode is `off` and the gate is dropped.
pub(super) async fn dev_rig_with(
    guard: bool,
    mode: Result<DevMode, ReasonCode>,
    tweak: impl FnOnce(&mut ProxyConfig),
) -> (Rig, Arc<FakeDevGate>) {
    let gate = FakeDevGate::new(mode);
    let dev: Arc<dyn DevGate> = gate.clone();
    let r = rig_cfg(move |c| {
        if guard {
            c.vm.gate_mode = GateMode::Shadow;
        }
        c.vm.attach_dev_gate(dev);
        tweak(c);
    })
    .await;
    (r, gate)
}

/// The rig with a Guard client and every connection given `mode`.
pub(super) async fn dev_rig(mode: DevMode) -> (Rig, Arc<FakeDevGate>) {
    dev_rig_with(true, Ok(mode), |_| {}).await
}

/// The rig with a Guard client whose development gate is the real one over
/// [`FakeDev`], every mode question answered `mode`.
pub(super) async fn guard_rig(
    mode: Result<DevEgressMode, Code>,
    tweak: impl FnOnce(&mut ProxyConfig),
) -> (Rig, Arc<FakeDev>) {
    let fake = FakeDev::new(mode);
    let dev: Arc<dyn DevGate> = Arc::new(fake.gate());
    let r = rig_cfg(move |c| {
        c.vm.gate_mode = GateMode::Shadow;
        c.vm.attach_dev_gate(dev);
        tweak(c);
    })
    .await;
    (r, fake)
}

/// One request over an intercepted connection of root system traffic.
pub(super) async fn system(r: &Rig, request: &str) -> String {
    through(r.vm, SYSTEM, &r.proxy_root, request).await
}

/// One request over an intercepted connection of the gated agent.
pub(super) async fn gated(r: &Rig, request: &str) -> String {
    through(r.vm, GATED, &r.proxy_root, request).await
}

pub(super) fn assert_refused(text: &str, reason: &str) {
    assert_status(text, 403);
    assert_has(text, format!(r#"{{"reason":"{reason}"}}"#));
}

pub(super) fn upstream_count(r: &Rig) -> usize {
    r.log.lock().unwrap().len()
}

pub(super) fn request(method: &str, path: &str, headers: &str, body: &str) -> String {
    let len = body.len();
    format!(
        "{method} {path} HTTP/1.1\r\nHost: {UP}\r\nConnection: close\r\n{headers}Content-Length: {len}\r\n\r\n{body}"
    )
}

/// The whole refusal answering `CONNECT target` from `preamble`.
async fn refused_connect(r: &Rig, preamble: &str, target: &str) -> String {
    let req = format!(
        "{preamble}CONNECT {target} HTTP/1.1\r\nHost: {target}\r\nConnection: close\r\n\r\n"
    );
    raw(r.vm, &req).await.1
}

/// The head answering `CONNECT target` from `preamble`.
async fn connect_head(r: &Rig, preamble: &str, target: &str) -> String {
    let mut s = TcpStream::connect(r.vm).await.unwrap();
    let req = format!("{preamble}CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        match s.read_u8().await {
            Ok(b) => head.push(b),
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&head).to_string()
}

/// An enforcing destination gate answering `answer`, with other ports open.
fn enforcing(answer: Reply<crate::vm::gate::GuardAnswer>) -> impl FnOnce(&mut ProxyConfig) {
    let gate: Arc<EnforceGate> = FakeGuard::new(answer).gate();
    move |c| {
        c.vm.gate_mode = GateMode::Enforce;
        c.vm.gate = Some(gate);
        c.vm.ports = PortPolicy {
            non_web: true,
            ..c.vm.ports
        };
    }
}

fn assert_injected(r: &Rig) {
    let up = seen(&r.log);
    assert_has(
        up.last().unwrap(),
        format!("authorization: {FAKE_SECRET_LOWER}"),
    );
}

/// Today's behaviour: a host with a secret is intercepted with it, a host
/// without one is an opaque tunnel. Returns how often the gate was asked.
async fn assert_as_before(guard: bool, mode: DevMode) -> usize {
    let (r, gate) = dev_rig_with(guard, Ok(mode), |_| {}).await;
    assert_status(&gated(&r, SPOOFY_GET).await, 200);
    assert_injected(&r);
    let (bare, bare_gate) = dev_rig_with(guard, Ok(mode), |_| {}).await;
    bare.store.index.lock().unwrap().clear();
    assert_opaque(&bare, GATED).await;
    gate.modes() + bare_gate.modes()
}

#[tokio::test]
async fn no_guard_client_tunnels_and_intercepts_as_before_and_never_asks() {
    assert_eq!(assert_as_before(false, DevMode::Refuse).await, 0);
}

#[tokio::test]
async fn mode_none_tunnels_and_intercepts_as_before() {
    assert_eq!(assert_as_before(true, DevMode::None).await, 2);
}

#[tokio::test]
async fn api_host_takes_reads_only_and_refusals_reach_nothing() {
    let (r, _) = dev_rig(DevMode::ApiReadOnly).await;
    assert_status(&gated(&r, SPOOFY_GET).await, 200);
    assert_injected(&r);
    for method in ["POST", "DELETE", "PUT", "PATCH"] {
        let text = gated(&r, &request(method, "/repos/x", "", "{}")).await;
        assert_refused(&text, "use_connector");
    }
    assert_eq!(upstream_count(&r), 1);
}

#[tokio::test]
async fn api_host_without_a_secret_is_intercepted_with_no_credential() {
    let (r, _) = dev_rig(DevMode::ApiReadOnly).await;
    r.store.index.lock().unwrap().clear();
    assert_status(&gated(&r, SPOOFY_GET).await, 200);
    let up = seen(&r.log);
    assert_has(&up[0], "authorization: bearer client-supplied");
    assert_lacks(&up[0], &["fake-secret-value"]);
    let text = gated(&r, &request("POST", "/x", "", "{}")).await;
    assert_refused(&text, "use_connector");
    assert_eq!(upstream_count(&r), 1);
}

#[tokio::test]
async fn ruled_host_without_a_ca_is_refused_never_tunnelled() {
    for mode in [DevMode::ApiReadOnly, DevMode::GitPushRule] {
        let (r, _) = dev_rig_with(true, Ok(mode), |c| c.vm.ca = None).await;
        let target = format!("{UP}:443");
        assert_refused(
            &refused_connect(&r, GATED, &target).await,
            "dev_gate_unavailable",
        );
        let no_vault = |c: &mut ProxyConfig| assert!(c.disable_interception());
        let (r2, _) = dev_rig_with(true, Ok(mode), no_vault).await;
        assert_refused(
            &refused_connect(&r2, GATED, &target).await,
            "dev_gate_unavailable",
        );
        assert_eq!(upstream_count(&r) + upstream_count(&r2), 0);
    }
}

#[tokio::test]
async fn destination_allow_never_lifts_the_api_refusal() {
    for answer in [ALLOW, USER_CONTROL] {
        let (r, _) = dev_rig_with(
            true,
            Ok(DevMode::ApiReadOnly),
            enforcing(Reply::Say(answer)),
        )
        .await;
        let text = gated(&r, &request("POST", "/repos/x", "", "{}")).await;
        assert_refused(&text, "use_connector");
        assert_eq!(upstream_count(&r), 0);
    }
}

#[tokio::test]
async fn off_443_an_api_host_is_refused_and_a_git_host_passes() {
    let tweak = enforcing(Reply::Say(ALLOW));
    let (r, gate) = dev_rig_with(true, Ok(DevMode::ApiReadOnly), tweak).await;
    let target = format!("{UP}:8443");
    assert_refused(&refused_connect(&r, GATED, &target).await, "use_connector");
    gate.set_mode(Ok(DevMode::GitPushRule));
    assert_status(&connect_head(&r, GATED, &target).await, 200);
}

#[tokio::test]
async fn ip_literal_is_refused_for_a_gated_agent_on_every_port_and_plain() {
    let tweak = enforcing(Reply::Say(ALLOW));
    let (r, gate) = dev_rig_with(true, Ok(DevMode::Refuse), tweak).await;
    for port in [443, 8443] {
        let head = refused_connect(&r, GATED, &format!("{LITERAL}:{port}")).await;
        assert_refused(&head, "dev_ip_literal");
    }
    let get =
        format!("{GATED}GET http://{LITERAL}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    assert_refused(&raw(r.vm, &get).await.1, "dev_ip_literal");
    gate.set_mode(Ok(DevMode::None));
    let head = refused_connect(&r, GATED, "127.0.0.1:443").await;
    assert_refused(&head, "destination_private");
    assert_eq!(upstream_count(&r), 0);
}

#[tokio::test]
async fn gate_error_refuses_connect_and_plain_with_its_reason() {
    let (r, _) = dev_rig_with(true, Err(DEV_GATE_UNAVAILABLE), |_| {}).await;
    let head = refused_connect(&r, GATED, &format!("{UP}:443")).await;
    assert_refused(&head, "dev_gate_unavailable");
    let get = format!("{GATED}GET http://{UP}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    assert_refused(&raw(r.vm, &get).await.1, "dev_gate_unavailable");
    assert_eq!(upstream_count(&r), 0);
}

#[tokio::test]
async fn system_caller_gets_no_credential_with_or_without_a_guard_client() {
    let (r, _) = dev_rig(DevMode::None).await;
    assert_opaque(&r, OWNER_SYSTEM).await;
    assert_eq!(r.store.index_reads.load(Ordering::SeqCst), 0);
    // No route lists `system` (#45 W8), so without a Guard client it is tunnelled as well.
    let (r, _) = dev_rig_with(false, Ok(DevMode::None), |_| {}).await;
    assert_opaque(&r, OWNER_SYSTEM).await;
}

#[tokio::test]
async fn a_system_caller_on_an_api_host_takes_reads_only_and_gets_no_secret() {
    let (r, fake) = guard_rig(Ok(DevEgressMode::ApiReadOnly), |_| {}).await;
    assert_status(&system(&r, SPOOFY_GET).await, 200);
    assert_lacks(&seen(&r.log)[0], &["fake-secret-value"]);
    for method in ["POST", "DELETE"] {
        let text = system(&r, &request(method, "/repos/x", "", "{}")).await;
        assert_refused(&text, "use_connector");
    }
    assert_eq!(upstream_count(&r), 1);
    assert_eq!(r.store.index_reads.load(Ordering::SeqCst), 0);
    let asked = fake.system_asked.lock().unwrap().clone();
    assert_eq!(asked[0], (SYSTEM_USER.to_owned(), UP.to_owned()));
}

#[tokio::test]
async fn a_system_caller_on_a_host_without_a_rule_is_tunnelled_as_before() {
    let (r, fake) = guard_rig(Ok(DevEgressMode::None), |_| {}).await;
    assert_opaque(&r, SYSTEM).await;
    assert_eq!(r.store.index_reads.load(Ordering::SeqCst), 0);
    assert_eq!(fake.system_asked.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_system_caller_is_refused_when_the_guard_gives_no_answer() {
    for code in [Code::Unavailable, Code::Unimplemented] {
        let (r, _) = guard_rig(Err(code), |_| {}).await;
        let head = refused_connect(&r, SYSTEM, &format!("{UP}:443")).await;
        assert_refused(&head, "dev_gate_unavailable");
        let get =
            format!("{SYSTEM}GET http://{UP}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
        assert_refused(&raw(r.vm, &get).await.1, "dev_gate_unavailable");
        assert_eq!(upstream_count(&r), 0);
    }
}

#[tokio::test]
async fn a_system_caller_refused_an_ip_literal_is_refused_before_any_tunnel() {
    let (r, fake) = guard_rig(Ok(DevEgressMode::Refuse), |_| {}).await;
    for preamble in [SYSTEM, V1_SYSTEM] {
        let head = refused_connect(&r, preamble, &format!("{LITERAL}:443")).await;
        assert_refused(&head, "dev_ip_literal");
    }
    let asked = fake.system_asked.lock().unwrap().clone();
    let want = [SYSTEM_USER, ""].map(|u| (u.to_owned(), LITERAL.to_owned()));
    assert_eq!(asked, want);
    assert_eq!(r.store.index_reads.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_system_caller_of_a_version_1_vm_is_refused_when_the_guard_gives_no_answer() {
    let (r, fake) = guard_rig(Err(Code::Unavailable), |_| {}).await;
    let head = refused_connect(&r, V1_SYSTEM, &format!("{UP}:443")).await;
    assert_refused(&head, "dev_gate_unavailable");
    let get =
        format!("{V1_SYSTEM}GET http://{UP}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    assert_refused(&raw(r.vm, &get).await.1, "dev_gate_unavailable");
    assert_eq!(upstream_count(&r), 0);
    let asked = fake.system_asked.lock().unwrap().clone();
    let want = (String::new(), UP.to_owned());
    assert_eq!(asked, [want.clone(), want]);
}

#[tokio::test]
async fn with_a_guard_client_a_connection_without_an_agent_is_refused_and_gets_no_secret() {
    let (r, gate) = dev_rig(DevMode::None).await;
    let target = format!("{UP}:443");
    for preamble in [NO_AGENT, V1_AGENT] {
        assert_status(&connect_head(&r, preamble, &target).await, 403);
        let head = refused_connect(&r, preamble, &target).await;
        assert_refused(&head, "no_agent_identity");
    }
    assert_eq!(gate.modes(), 0);
    assert_eq!(r.store.index_reads.load(Ordering::SeqCst), 0);
    assert_eq!(upstream_count(&r), 0);
}

#[tokio::test]
async fn without_a_guard_client_a_connection_without_an_agent_is_served_without_a_secret() {
    let (r, gate) = dev_rig_with(false, Ok(DevMode::None), |_| {}).await;
    // Served (tunnelled, not refused), but no route lists no agent (#45 W8): no secret.
    assert_opaque(&r, NO_AGENT).await;
    assert_eq!(gate.modes(), 0);
}

/// Reads carrying a method-override header, in a spelling each.
const OVERRIDDEN: [(&str, &str); 5] = [
    ("GET", "X-HTTP-Method-Override: POST\r\n"),
    ("GET", "x-http-method: DELETE\r\n"),
    ("GET", "X-Method-Override: PUT\r\n"),
    (
        "GET",
        "X-Method-Override: GET\r\nx-method-override: PUT\r\n",
    ),
    ("HEAD", "X-HTTP-Method-Override: DELETE\r\n"),
];

#[tokio::test]
async fn method_override_headers_are_refused_on_ruled_hosts_before_any_upstream_io() {
    for mode in [DevMode::ApiReadOnly, DevMode::GitPushRule] {
        let (r, gate) = dev_rig(mode).await;
        for (method, header) in OVERRIDDEN {
            let text = gated(&r, &request(method, "/org/repo.git/info/refs", header, "")).await;
            assert_status(&text, 403);
            if method == "GET" {
                assert_refused(&text, "use_connector");
            }
        }
        assert_eq!(upstream_count(&r), 0);
        assert_eq!(gate.push_count(), 0);
        let plain = request("GET", "/org/repo.git/info/refs", "", "");
        assert_status(&gated(&r, &plain).await, 200);
        assert_eq!(upstream_count(&r), 1);
    }
}

#[tokio::test]
async fn method_override_headers_are_forwarded_unchanged_without_a_rule() {
    for (guard, mode) in [(false, DevMode::Refuse), (true, DevMode::None)] {
        let (r, _) = dev_rig_with(guard, Ok(mode), |_| {}).await;
        let header = "X-HTTP-Method-Override: POST\r\n";
        let get = request("GET", "/org/repo.git/info/refs", header, "");
        assert_status(&gated(&r, &get).await, 200);
        assert_has(&seen(&r.log)[0], "x-http-method-override: post");
    }
}
