use super::*;
use crate::shared::VmKind;
use guard_proto::computer::v1::VmKind as PbKind;
use service_kit::mtls::SpiffeId;

#[test]
fn only_the_computer_runtime_is_allowed() {
    let ok = SpiffeId::parse("spiffe://magnet.local/computer-runtime").unwrap();
    assert!(check_caller(&ok).is_ok());
    for uri in [
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "spiffe://magnet.local/computer-runtime/x",
    ] {
        let err = check_caller(&SpiffeId::parse(uri).unwrap()).unwrap_err();
        assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
    }
}

#[test]
fn kind_is_required() {
    assert!(vm_kind(0).is_err());
    assert!(vm_kind(99).is_err());
    assert_eq!(vm_kind(PbKind::Shared as i32).unwrap(), VmKind::Shared);
}

mod agent_input {
    use action_hash::{action_hash_value, HashInput, KIND_TOOL_CALL};
    use exec_token::{
        mint_action, mint_key_set, ActionClaims, KeySetClaims, SigningKey, AUDIENCE_AGENT_COMPUTER,
        AUDIENCE_KEY_SET,
    };
    use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
    use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
    use tokio_stream::wrappers::TcpListenerStream;
    use tonic::transport::{Channel, Endpoint, Server};

    use super::*;
    use crate::desktop::DesktopConfig;
    use crate::desktop_ready::fake::FakeProbe;
    use crate::host::{FakeHost, LimitedReply};
    use crate::keys_tests::{cfg, published, root};

    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const TOOL: &str = "computer@1:click";

    fn trusted(guard: &SigningKey, now: u64) -> Arc<TrustedKeys> {
        let root = root();
        let keys = Arc::new(TrustedKeys::new(Some(root.public_key_bytes())));
        let claims = KeySetClaims {
            iss: "policy-guard".into(),
            aud: AUDIENCE_KEY_SET.into(),
            iat: now,
            exp: now + 600,
            keys: vec![published(guard, now + 3600)],
        };
        keys.accept(&mint_key_set(&root, &claims).unwrap(), now)
            .unwrap();
        keys
    }

    fn token(guard: &SigningKey, now: u64) -> String {
        token_for(guard, now, TOOL, &serde_json::json!({ "button": "1" }))
    }

    fn token_for(
        guard: &SigningKey,
        now: u64,
        tool: &str,
        arguments: &serde_json::Value,
    ) -> String {
        let input = HashInput {
            user_id: "user",
            agent_id: AGENT,
            task_id: "task",
            kind: KIND_TOOL_CALL,
            tool_ref: tool,
            destination: "desktop",
            credential_handle: "",
        };
        let claims = ActionClaims {
            jti: "j1".into(),
            iss: "policy-guard".into(),
            aud: AUDIENCE_AGENT_COMPUTER.into(),
            sub: AGENT.into(),
            uid: "user".into(),
            tid: "task".into(),
            rid: "req".into(),
            did: "dec".into(),
            tool: tool.into(),
            ah: hex::encode(action_hash_value(&input, arguments)),
            iat: now,
            exp: now + 120,
            una: false,
        };
        mint_action(guard, &claims).unwrap()
    }

    fn request(token: String) -> AgentInputRequest {
        AgentInputRequest {
            agent_id: AGENT.into(),
            display: 3,
            kind: "click".into(),
            args: vec!["1".into()],
            execution_token: token,
            tool_ref: TOOL.into(),
            arguments: br#"{"button":"1"}"#.to_vec(),
            destination: "desktop".into(),
            credential_handle: String::new(),
        }
    }

    async fn serve(ca: &TestCa, host: &Arc<FakeHost>, keys: Arc<TrustedKeys>) -> u16 {
        let home = tempfile::tempdir().unwrap();
        let config = DesktopConfig {
            home_root: home.path().to_str().unwrap().into(),
            ..DesktopConfig::default()
        };
        let manager = Arc::new(DesktopManager::with_probe(
            host.clone(),
            config,
            FakeProbe::ready_after(0),
        ));
        let service = DesktopService::new(manager, keys, Arc::new(Ledger::new()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = Server::builder()
            .tls_config(cfg(ca, "spiffe://magnet.local/vm-daemon").server_tls())
            .unwrap()
            .add_service(service.into_server())
            .serve_with_incoming(TcpListenerStream::new(listener));
        // The temp home goes with the server task when the test's runtime shuts down.
        tokio::spawn(async move {
            let _home = home;
            server.await
        });
        port
    }

    fn client(ca: &TestCa, port: u16) -> DesktopClient<Channel> {
        let uri = "spiffe://magnet.local/computer-runtime";
        let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
            .unwrap()
            .tls_config(cfg(ca, uri).client_tls(TEST_DNS_NAME))
            .unwrap()
            .connect_lazy();
        DesktopClient::new(channel)
    }

    /// Starts `AGENT`'s desktop on display 3; returns the number of host lines so far.
    async fn ensure(c: &mut DesktopClient<Channel>, host: &FakeHost) -> usize {
        host.reply("id -u", 0, "20001\n");
        host.reply("systemctl is-active", 3, "");
        c.ensure_desktop(EnsureDesktopRequest {
            agent_id: AGENT.into(),
            kind: PbKind::Shared as i32,
            shared_enabled: false,
            display: 3,
        })
        .await
        .unwrap();
        host.lines().len()
    }

    async fn refusal(c: &mut DesktopClient<Channel>, r: AgentInputRequest) -> String {
        let status = c.agent_input(r).await.unwrap_err();
        assert_eq!(status.code(), tonic::Code::FailedPrecondition);
        status.message().to_string()
    }

    #[tokio::test(start_paused = true)]
    async fn input_reaches_the_host_only_with_a_valid_unused_token() {
        let (ca, host, guard) = (
            TestCa::new(),
            Arc::new(FakeHost::new()),
            SigningKey::generate("g1"),
        );
        let now = unix_now();
        let port = serve(&ca, &host, trusted(&guard, now)).await;
        let mut c = client(&ca, port);
        let before = ensure(&mut c, &host).await;
        assert_eq!(
            refusal(&mut c, request(String::new())).await,
            "token_missing"
        );
        let mut wrong = request(token(&guard, now));
        wrong.args = vec!["3".into()];
        assert_eq!(refusal(&mut c, wrong).await, "token_mismatch");
        assert_eq!(host.lines().len(), before);
        let out = c.agent_input(request(token(&guard, now))).await.unwrap();
        assert_eq!(out.into_inner().content_type, "application/json");
        let ran = host.lines();
        let click = |l: &&String| l.ends_with(" xdotool click 1");
        assert_eq!(ran[before..].iter().filter(click).count(), 1);
        let again = request(token(&guard, now));
        assert_eq!(refusal(&mut c, again).await, "token_replayed");
        assert_eq!(host.lines(), ran, "a replay reaches the host zero times");
    }

    #[tokio::test]
    async fn a_screenshot_returns_its_png_and_content_type() {
        let (ca, host, guard) = (
            TestCa::new(),
            Arc::new(FakeHost::new()),
            SigningKey::generate("g1"),
        );
        let now = unix_now();
        let port = serve(&ca, &host, trusted(&guard, now)).await;
        let mut c = client(&ca, port);
        ensure(&mut c, &host).await;
        let png = b"\x89PNG\r\n\x1a\nimage".to_vec();
        let reply = LimitedReply {
            stdout: png.clone(),
            ..LimitedReply::default()
        };
        host.reply_limited("runuser", reply);
        let tool = "computer@1:screenshot";
        let r = AgentInputRequest {
            kind: "screenshot".into(),
            args: vec![],
            execution_token: token_for(&guard, now, tool, &serde_json::json!({})),
            tool_ref: tool.into(),
            arguments: b"{}".to_vec(),
            ..request(String::new())
        };
        let out = c.agent_input(r).await.unwrap().into_inner();
        assert_eq!(out.result, png);
        assert_eq!(out.content_type, "image/png");
    }

    #[tokio::test]
    async fn input_naming_another_display_is_refused_display_mismatch() {
        let (ca, host, guard) = (
            TestCa::new(),
            Arc::new(FakeHost::new()),
            SigningKey::generate("g1"),
        );
        let now = unix_now();
        let port = serve(&ca, &host, trusted(&guard, now)).await;
        let mut c = client(&ca, port);
        let before = ensure(&mut c, &host).await;
        let mut other = request(token(&guard, now));
        other.display = 4;
        assert_eq!(refusal(&mut c, other).await, "display_mismatch");
        assert_eq!(host.lines().len(), before);
    }

    #[tokio::test]
    async fn without_trusted_keys_no_input_reaches_the_host() {
        let (ca, host, guard) = (
            TestCa::new(),
            Arc::new(FakeHost::new()),
            SigningKey::generate("g1"),
        );
        let port = serve(&ca, &host, Arc::new(TrustedKeys::new(None))).await;
        let mut c = client(&ca, port);
        let r = request(token(&guard, unix_now()));
        assert_eq!(refusal(&mut c, r).await, "token_invalid");
        assert_eq!(host.lines(), Vec::<String>::new());
    }
}

mod restore_wiring {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    use super::*;
    use crate::desktop::DesktopConfig;
    use crate::host::FakeHost;
    use crate::relay::{NoHead, RelayTarget};
    use crate::transport::serve_egress;
    use crate::vsock::TcpDial;

    /// The production egress relay (`serve_egress`, what `start_egress_relay` runs) and a
    /// `DesktopService::new` hold the same process-wide handle: what the relay carries is what
    /// the service's `PostRestore` resets.
    #[tokio::test]
    async fn the_egress_relay_and_a_new_service_share_one_reset_handle() {
        let echo = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = RelayTarget {
            name: "test-egress",
            dial: Arc::new(TcpDial(echo.local_addr().unwrap())),
            head: Arc::new(NoHead),
        };
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = echo.accept().await {
                tokio::spawn(async move {
                    let (mut r, mut w) = sock.split();
                    let _ = tokio::io::copy(&mut r, &mut w).await;
                });
            }
        });
        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = probe.local_addr().unwrap();
        drop(probe);
        serve_egress(addr, target, std::future::pending())
            .await
            .unwrap();
        let manager = Arc::new(DesktopManager::new(
            Arc::new(FakeHost::new()),
            DesktopConfig::default(),
        ));
        let service = DesktopService::new(
            manager,
            Arc::new(TrustedKeys::new(None)),
            Arc::new(Ledger::new()),
        );

        let mut sock = TcpStream::connect(addr).await.unwrap();
        sock.write_all(b"x").await.unwrap();
        let mut back = [0u8; 1];
        tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut back))
            .await
            .expect("no echo")
            .unwrap();
        // The echo came back, so the relay is carrying the connection: the service sees it.
        assert!(service.restore.0.live() >= 1);
        assert!(service.restore.0.reset() >= 1);
        let read = tokio::time::timeout(Duration::from_secs(10), sock.read(&mut back)).await;
        assert!(matches!(read.expect("still open"), Ok(0) | Err(_)));
    }
}

mod sync_filesystems {
    use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
    use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
    use tokio_stream::wrappers::TcpListenerStream;
    use tonic::transport::{Channel, Endpoint, Server};

    use super::*;
    use crate::desktop::DesktopConfig;
    use crate::host::FakeHost;
    use crate::keys_tests::cfg;

    /// Serves a `Desktop` service running its commands on `host`; returns a client of `uri`.
    async fn client(host: &Arc<FakeHost>, uri: &str) -> DesktopClient<Channel> {
        let ca = TestCa::new();
        let manager = Arc::new(DesktopManager::new(host.clone(), DesktopConfig::default()));
        let keys = Arc::new(TrustedKeys::new(None));
        let service = DesktopService::new(manager, keys, Arc::new(Ledger::new()))
            .with_clock(host.clone(), clock::wake_handle());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = Server::builder()
            .tls_config(cfg(&ca, "spiffe://magnet.local/vm-daemon").server_tls())
            .unwrap()
            .add_service(service.into_server())
            .serve_with_incoming(TcpListenerStream::new(listener));
        tokio::spawn(server);
        let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
            .unwrap()
            .tls_config(cfg(&ca, uri).client_tls(TEST_DNS_NAME))
            .unwrap()
            .connect_lazy();
        DesktopClient::new(channel)
    }

    #[tokio::test]
    async fn a_caller_other_than_the_runtime_is_refused_and_nothing_is_synced() {
        let host = Arc::new(FakeHost::new());
        let mut c = client(&host, "spiffe://magnet.local/platform-api").await;
        let status = c
            .sync_filesystems(SyncFilesystemsRequest {})
            .await
            .unwrap_err();
        assert_eq!(status.code(), tonic::Code::PermissionDenied);
        assert_eq!(host.lines(), Vec::<String>::new());
    }

    #[tokio::test]
    async fn the_runtime_gets_every_filesystem_synced() {
        let host = Arc::new(FakeHost::new());
        let mut c = client(&host, "spiffe://magnet.local/computer-runtime").await;
        c.sync_filesystems(SyncFilesystemsRequest {}).await.unwrap();
        assert_eq!(host.lines(), vec!["sync".to_string()]);
    }

    #[tokio::test]
    async fn a_failing_sync_answers_sync_failed() {
        let host = Arc::new(FakeHost::new());
        host.reply("sync", 1, "");
        let mut c = client(&host, "spiffe://magnet.local/computer-runtime").await;
        let status = c
            .sync_filesystems(SyncFilesystemsRequest {})
            .await
            .unwrap_err();
        assert_eq!(status.code(), tonic::Code::Internal);
        assert_eq!(status.message(), "sync_failed");
    }
}
