//! Tests of who may reach a program: the takeover and broken-desktop gates, the units a stop can
//! touch, the uid a log is read with, and the log wrapper.

use std::sync::Arc;

use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::StopAgentProgramsRequest;
use serde_json::json;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Certificate, Channel, ClientTlsConfig, Endpoint, Server};

use super::capture::RESULT_MAX_BYTES;
use super::programs_tests::{
    json_of, listing, start_args, stops, unit_line, vsock, vsock_running, ID, LIST, OTHER_ID,
    RANDOM,
};
use super::programs_unit::{program_unit_name, LOG_READ_MAX_BYTES, PROGRAM_WRAPPER};
use super::session_tests::{healthy_host, manager, strings, AGENT};
use super::{DesktopConfig, DesktopManager};
use crate::api::DesktopService;
use crate::error::DesktopError;
use crate::host::{FakeHost, LimitedReply};
use crate::keys::TrustedKeys;
use crate::keys_tests::cfg;
use crate::token::Ledger;

#[tokio::test]
async fn start_keeps_every_gate_and_only_the_exact_kinds_skip_them() {
    let host = healthy_host();
    let (m, before) = vsock_running(&host).await;
    m.set_control(AGENT, true).unwrap();
    let held = m
        .agent_input(AGENT, 3, "start_program", &start_args())
        .await;
    assert_eq!(held, Err(DesktopError::ControlHeldByUser));
    m.set_control(AGENT, false).unwrap();
    let wrong = m
        .agent_input(AGENT, 4, "start_program", &start_args())
        .await;
    assert_eq!(wrong, Err(DesktopError::DisplayMismatch));
    let range = m
        .agent_input(AGENT, 0, "start_program", &start_args())
        .await;
    assert!(matches!(range, Err(DesktopError::InvalidArgument(_))));

    m.set_control(AGENT, true).unwrap();
    for kind in [
        "stop_program_x",
        "xstop_program",
        "stop_programs",
        "list_programs2",
        "STOP_PROGRAM",
        " stop_program",
    ] {
        let err = m.agent_input(AGENT, 3, kind, &strings(&["web"])).await;
        assert!(
            matches!(err, Err(DesktopError::InvalidArgument(_))),
            "{kind}"
        );
    }
    assert_eq!(host.lines().len(), before);
}

#[tokio::test]
async fn the_three_kinds_work_with_the_lock_held_and_any_display() {
    let host = healthy_host();
    let (m, _) = vsock_running(&host).await;
    m.set_control(AGENT, true).unwrap();
    host.reply(LIST, 0, &unit_line(ID, RANDOM, "web", "active", "running"));
    host.reply("stat -c %u", 0, "20001\n");
    for display in [3, 4, 0, -1, 99_999] {
        let list = m
            .agent_input(AGENT, display, "list_programs", &[])
            .await
            .unwrap();
        let web = json!({"programs": [{"name": "web", "state": "running"}]});
        assert_eq!(json_of(&list), web);
        let logs = strings(&["web", "5"]);
        m.agent_input(AGENT, display, "program_logs", &logs)
            .await
            .unwrap();
        let stop = strings(&["web"]);
        let out = m
            .agent_input(AGENT, display, "stop_program", &stop)
            .await
            .unwrap();
        assert_eq!(json_of(&out), json!({"name": "web", "running": false}));
    }
    assert!(
        m.is_held_by_user(AGENT).unwrap(),
        "stop leaves the lock alone"
    );
}

#[tokio::test]
async fn the_three_kinds_work_with_no_desktop_and_a_cold_boot_lists_nothing() {
    let host = healthy_host();
    let m = manager(&host);
    let list = m.agent_input(AGENT, 3, "list_programs", &[]).await.unwrap();
    assert_eq!(json_of(&list), json!({"programs": []}));

    host.reply("stat -c %u", 0, "20001\n");
    let reply = LimitedReply {
        stdout: b"one\ntwo\n".to_vec(),
        ..LimitedReply::default()
    };
    host.reply_limited("setpriv", reply);
    let logs = m
        .agent_input(AGENT, 3, "program_logs", &strings(&["web", "5"]))
        .await;
    let expected = json!({"name": "web", "lines": ["one", "two"], "truncated": false});
    assert_eq!(json_of(&logs.unwrap()), expected);

    host.reply(LIST, 0, &unit_line(ID, RANDOM, "web", "failed", "failed"));
    m.agent_input(AGENT, 3, "stop_program", &strings(&["web"]))
        .await
        .unwrap();
    assert_eq!(stops(&host).len(), 1);
}

#[tokio::test]
async fn stop_reaches_only_the_agents_own_program_units() {
    let host = healthy_host();
    let m = vsock(&host);
    let other_glob =
        format!("systemctl list-units --all --plain --no-legend magnet-prog-{OTHER_ID}-");
    host.reply(
        &other_glob,
        0,
        &unit_line(OTHER_ID, RANDOM, "web", "active", "running"),
    );
    for name in ["web", "magnet-exec-1", "magnet-desktop"] {
        let err = m
            .agent_input(AGENT, 3, "stop_program", &strings(&[name]))
            .await;
        assert_eq!(
            err,
            Err(DesktopError::InvalidArgument(format!(
                "no program named {name}"
            ))),
        );
    }
    for name in [
        format!("magnet-desktop-{ID}.service"),
        format!("magnet-prog-{OTHER_ID}-{RANDOM}-web"),
        "../../etc".into(),
    ] {
        let err = m
            .agent_input(AGENT, 3, "stop_program", std::slice::from_ref(&name))
            .await;
        assert!(
            matches!(err, Err(DesktopError::InvalidArgument(_))),
            "{name}"
        );
    }
    let foreign = [
        unit_line(OTHER_ID, RANDOM, "web", "active", "running"),
        format!("magnet-desktop-{ID}.service loaded active running desktop\n"),
        format!("magnet-exec-{ID}-1.service loaded active running exec\n"),
    ];
    host.reply(LIST, 0, &foreign.concat());
    let list = m.agent_input(AGENT, 3, "list_programs", &[]).await.unwrap();
    assert_eq!(json_of(&list), json!({"programs": []}));
    let err = m
        .agent_input(AGENT, 3, "stop_program", &strings(&["web"]))
        .await;
    assert!(err.is_err());
    assert_eq!(stops(&host), Vec::<String>::new());
}

#[tokio::test]
async fn a_stop_unloads_the_unit_and_tolerates_one_already_gone() {
    let host = healthy_host();
    let m = vsock(&host);
    host.reply(LIST, 0, &unit_line(ID, RANDOM, "web", "active", "running"));
    let unit = program_unit_name(ID, RANDOM, "web");
    host.reply("systemctl stop", 5, "");
    host.reply("systemctl reset-failed", 1, "");
    m.agent_input(AGENT, 3, "stop_program", &strings(&["web"]))
        .await
        .unwrap();
    let lines = host.lines();
    assert!(lines.contains(&format!("systemctl reset-failed {unit}.service")));

    host.reply("systemctl stop", 1, "");
    let err = m
        .agent_input(AGENT, 3, "stop_program", &strings(&["web"]))
        .await;
    assert!(matches!(
        err,
        Err(DesktopError::CommandFailed { status: 1, .. })
    ));
}

#[tokio::test]
async fn stop_all_stops_every_loaded_program() {
    let host = healthy_host();
    let m = vsock(&host);
    m.stop_all_programs(AGENT).await.unwrap();
    assert_eq!(stops(&host).len(), 0);
    host.reply(LIST, 0, &listing(2, 1));
    m.stop_all_programs(AGENT).await.unwrap();
    assert_eq!(stops(&host).len(), 3);
    assert!(m.stop_all_programs("bad").await.is_err());
}

/// A `Desktop` server over `host` behind the real mTLS listener; returns its port.
async fn serve_desktop(ca: &TestCa, host: &Arc<FakeHost>) -> u16 {
    let m = Arc::new(DesktopManager::new(host.clone(), DesktopConfig::default()));
    let keys = Arc::new(TrustedKeys::new(None));
    let service = DesktopService::new(m, keys, Arc::new(Ledger::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(ca, "spiffe://magnet.local/vm-daemon").server_tls())
        .unwrap()
        .add_service(service.into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    port
}

fn desktop_client(port: u16, tls: ClientTlsConfig) -> DesktopClient<Channel> {
    let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(tls)
        .unwrap()
        .connect_lazy();
    DesktopClient::new(channel)
}

fn stop_request(agent_id: &str) -> StopAgentProgramsRequest {
    StopAgentProgramsRequest {
        agent_id: agent_id.into(),
    }
}

#[tokio::test]
async fn stop_agent_programs_stops_only_that_agents_units_for_the_runtime() {
    let (ca, host) = (TestCa::new(), healthy_host());
    let port = serve_desktop(&ca, &host).await;
    let tls = cfg(&ca, "spiffe://magnet.local/computer-runtime").client_tls(TEST_DNS_NAME);
    let mut runtime = desktop_client(port, tls);
    let web = unit_line(ID, RANDOM, "web", "active", "running");
    let foreign = unit_line(OTHER_ID, RANDOM, "web", "active", "running");
    host.reply(LIST, 0, &format!("{web}{foreign}"));
    runtime
        .stop_agent_programs(stop_request(AGENT))
        .await
        .unwrap();
    let stopped = stops(&host);
    assert_eq!(stopped.len(), 1, "{stopped:?}");
    assert!(stopped[0].contains(ID), "{stopped:?}");
    let bad = runtime.stop_agent_programs(stop_request("bad")).await;
    assert_eq!(bad.unwrap_err().code(), tonic::Code::InvalidArgument);
}

#[tokio::test]
async fn stop_agent_programs_refuses_every_caller_but_the_runtime() {
    let (ca, host) = (TestCa::new(), healthy_host());
    let port = serve_desktop(&ca, &host).await;
    host.reply(LIST, 0, &listing(2, 1));
    for uri in [
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "spiffe://magnet.local/computer-runtime/x",
    ] {
        let mut other = desktop_client(port, cfg(&ca, uri).client_tls(TEST_DNS_NAME));
        let err = other.stop_agent_programs(stop_request(AGENT)).await;
        assert_eq!(
            err.unwrap_err().code(),
            tonic::Code::PermissionDenied,
            "{uri}"
        );
    }
    // A local process in the guest trusts the CA at best, but holds no client certificate: the
    // listener ends the handshake before any handler runs.
    let anonymous = ClientTlsConfig::new()
        .ca_certificate(Certificate::from_pem(ca.ca_pem()))
        .domain_name(TEST_DNS_NAME);
    let mut local = desktop_client(port, anonymous);
    assert!(local
        .stop_agent_programs(stop_request(AGENT))
        .await
        .is_err());
    assert_eq!(stops(&host).len(), 0);
}

#[tokio::test]
async fn logs_are_read_as_the_homes_owner_never_as_another_uid() {
    let host = healthy_host();
    let m = vsock(&host);
    host.reply("stat -c %u", 1, "");
    let args = strings(&["web", "7"]);
    let none = m
        .agent_input(AGENT, 3, "program_logs", &args)
        .await
        .unwrap();
    assert_eq!(json_of(&none)["lines"], json!([]));
    assert!(!host.lines().iter().any(|l| l.starts_with("setpriv")));

    host.reply("stat -c %u", 0, "0\n");
    let err = m.agent_input(AGENT, 3, "program_logs", &args).await;
    assert!(matches!(err, Err(DesktopError::Policy(_))), "{err:?}");
    assert!(!host.lines().iter().any(|l| l.starts_with("setpriv")));

    host.reply("stat -c %u", 0, "20001\n");
    let hung = LimitedReply {
        hangs: true,
        ..LimitedReply::default()
    };
    host.reply_limited("setpriv", hung);
    let err = m.agent_input(AGENT, 3, "program_logs", &args).await;
    assert!(
        err.is_err(),
        "a fifo in place of the log must not hang the call"
    );
    let read = host.lines().pop().unwrap();
    assert!(
        read.starts_with("setpriv --reuid=20001 --regid=20001 --clear-groups"),
        "{read}"
    );
    assert!(read.contains("/.magnet-programs/web.log 7 "), "{read}");
}

#[tokio::test]
async fn the_largest_log_result_fits_the_daemon_result_cap() {
    let host = healthy_host();
    let m = vsock(&host);
    host.reply("stat -c %u", 0, "20001\n");
    let reply = LimitedReply {
        stdout: vec![1; LOG_READ_MAX_BYTES + 10],
        ..LimitedReply::default()
    };
    host.reply_limited("setpriv", reply);
    let out = m
        .agent_input(AGENT, 3, "program_logs", &strings(&["web", "1"]))
        .await
        .unwrap();
    assert!(out.result.len() <= RESULT_MAX_BYTES);
    assert_eq!(json_of(&out)["truncated"], true);
}

/// Runs the real wrapper with `/bin/sh`, with this log segment size.
fn run_wrapper(command: &str, segment: u32) -> (i32, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let log_dir = dir.path().join("logs");
    let status = std::process::Command::new("/bin/sh")
        .args(["-c", PROGRAM_WRAPPER, "program", command])
        .arg(&log_dir)
        .arg(log_dir.join("web.log"))
        .arg(segment.to_string())
        .arg(dir.path())
        .status()
        .unwrap();
    (status.code().unwrap(), dir)
}

#[test]
fn the_wrapper_logs_output_and_keeps_the_exit_status() {
    let (status, dir) = run_wrapper("echo out; echo err >&2; exit 7", 1024);
    assert_eq!(status, 7);
    let log = std::fs::read_to_string(dir.path().join("logs/web.log")).unwrap();
    assert_eq!(log, "out\nerr\n");
}

#[test]
fn the_wrapper_caps_the_log_and_the_program_keeps_running_past_it() {
    let (status, dir) = run_wrapper("seq 1 2000; echo alive >marker; exit 3", 256);
    assert_eq!(status, 3, "the program was not killed by its log");
    assert!(dir.path().join("marker").exists());
    let size = |name: &str| std::fs::metadata(dir.path().join(name)).unwrap().len();
    assert!(size("logs/web.log") <= 256);
    assert_eq!(size("logs/web.log.1"), 256, "the older segment is kept");
    let newest = std::fs::read_to_string(dir.path().join("logs/web.log")).unwrap();
    assert!(newest.ends_with("2000\n"), "{newest}");
}

#[test]
fn the_wrapper_survives_a_log_it_cannot_write() {
    let dir = tempfile::tempdir().unwrap();
    let blocked = dir.path().join("file");
    std::fs::write(&blocked, "").unwrap();
    let status = std::process::Command::new("/bin/sh")
        .args(["-c", PROGRAM_WRAPPER, "program", "seq 1 2000; exit 4"])
        .arg(&blocked)
        .arg(blocked.join("web.log"))
        .arg("256")
        .arg(dir.path())
        .stderr(std::process::Stdio::null())
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(4));
}
