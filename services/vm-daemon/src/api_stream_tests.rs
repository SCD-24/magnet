//! `StreamDesktop` over real mTLS gRPC: viewer input reaches the desktop only while the user holds
//! the agent's input lock and the stream holds a valid control token for the agent.

use std::sync::Arc;
use std::time::Duration;

use exec_token::{
    mint_action, mint_control, mint_key_set, ActionClaims, ControlClaims, KeySetClaims, SigningKey,
    AUDIENCE_AGENT_COMPUTER, AUDIENCE_DESKTOP_CONTROL, AUDIENCE_KEY_SET,
};
use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::{SetControlRequest, StreamDesktopRequest, StreamDesktopResponse};
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio::io::AsyncReadExt;
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;
use tokio_stream::wrappers::{ReceiverStream, TcpListenerStream};
use tonic::transport::{Channel, Endpoint, Server};
use tonic::Streaming;

use crate::api::DesktopService;
use crate::desktop::{DesktopConfig, DesktopManager};
use crate::host::FakeHost;
use crate::keys::{unix_now, TrustedKeys};
use crate::keys_tests::{cfg, published, root};
use crate::token::Ledger;

const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const HANDSHAKE: &[u8] = b"RFB 003.008\n\x01\x01";
const KEY: &[u8] = &[4, 1, 0, 0, 0, 0, 0, 0x61];
const UPDATE: &[u8] = &[3, 1, 0, 0, 0, 0, 5, 0, 3, 32];

/// Keys of a root-signed set naming `guard`, as the Policy Guard publishes them.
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

fn control_token(key: &SigningKey, sub: &str, exp: u64) -> String {
    let claims = ControlClaims {
        jti: "j1".into(),
        iss: "policy-guard".into(),
        aud: AUDIENCE_DESKTOP_CONTROL.into(),
        sub: sub.into(),
        uid: "user".into(),
        iat: exp - 60,
        exp,
    };
    mint_control(key, &claims).unwrap()
}

fn action_token(key: &SigningKey, now: u64) -> String {
    let claims = ActionClaims {
        jti: "j1".into(),
        iss: "policy-guard".into(),
        aud: AUDIENCE_AGENT_COMPUTER.into(),
        sub: AGENT.into(),
        uid: "user".into(),
        tid: "task".into(),
        rid: "req".into(),
        did: "dec".into(),
        tool: "computer@1:click".into(),
        ah: "h".into(),
        iat: now,
        exp: now + 60,
        una: false,
    };
    mint_action(key, &claims).unwrap()
}

struct Desktop {
    _dir: tempfile::TempDir,
    listener: UnixListener,
    client: DesktopClient<Channel>,
}

async fn serve(keys: Arc<TrustedKeys>) -> Desktop {
    let (ca, dir) = (TestCa::new(), tempfile::tempdir().unwrap());
    let run_dir = dir
        .path()
        .join(format!("agent-{}", AGENT.to_ascii_lowercase()));
    std::fs::create_dir(&run_dir).unwrap();
    let listener = UnixListener::bind(run_dir.join("vnc.sock")).unwrap();
    let config = DesktopConfig {
        run_root: dir.path().to_str().unwrap().into(),
        ..DesktopConfig::default()
    };
    let manager = Arc::new(DesktopManager::new(Arc::new(FakeHost::new()), config));
    let service = DesktopService::new(manager, keys, Arc::new(Ledger::new()));
    let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = tcp.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(&ca, "spiffe://magnet.local/vm-daemon").server_tls())
        .unwrap()
        .add_service(service.into_server())
        .serve_with_incoming(TcpListenerStream::new(tcp));
    tokio::spawn(server);
    let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(cfg(&ca, "spiffe://magnet.local/computer-runtime").client_tls(TEST_DNS_NAME))
        .unwrap()
        .connect_lazy();
    Desktop {
        _dir: dir,
        listener,
        client: DesktopClient::new(channel),
    }
}

/// One open viewer stream and the desktop end of its VNC socket.
struct Viewer {
    tx: mpsc::Sender<StreamDesktopRequest>,
    _out: Streaming<StreamDesktopResponse>,
    desktop: UnixStream,
}

impl Viewer {
    async fn send(&self, data: &[u8], control_token: String) {
        let m = StreamDesktopRequest {
            agent_id: AGENT.into(),
            data: data.to_vec(),
            control_token,
        };
        self.tx.send(m).await.unwrap();
    }

    async fn read_n(&mut self, n: usize) -> Vec<u8> {
        let mut got = vec![0_u8; n];
        tokio::time::timeout(Duration::from_secs(10), self.desktop.read_exact(&mut got))
            .await
            .expect("the desktop never received the bytes")
            .unwrap();
        got
    }

    /// Sends a key event then a screen update; true when the key reached the desktop.
    async fn key_passes(&mut self, control_token: String) -> bool {
        self.send(&[KEY, UPDATE].concat(), control_token).await;
        let got = self.read_n(UPDATE.len()).await;
        if got == UPDATE {
            return false;
        }
        let rest = self.read_n(KEY.len()).await;
        assert_eq!([got, rest].concat(), [KEY, UPDATE].concat());
        true
    }
}

impl Desktop {
    /// Opens a stream whose first message carries the handshake, a key event and an update; the
    /// key never passes there because no token came with or before it.
    async fn open(&mut self) -> Viewer {
        let (tx, rx) = mpsc::channel(8);
        let opening = StreamDesktopRequest {
            agent_id: AGENT.into(),
            data: [HANDSHAKE, KEY, UPDATE].concat(),
            control_token: String::new(),
        };
        tx.send(opening).await.unwrap();
        let out = self
            .client
            .stream_desktop(ReceiverStream::new(rx))
            .await
            .unwrap()
            .into_inner();
        let mut viewer = Viewer {
            tx,
            _out: out,
            desktop: self.listener.accept().await.unwrap().0,
        };
        assert_eq!(
            viewer.read_n(HANDSHAKE.len() + UPDATE.len()).await,
            [HANDSHAKE, UPDATE].concat(),
            "a key event reached the desktop without a control token"
        );
        viewer
    }

    async fn set_control(&mut self, held_by_user: bool) {
        self.client
            .set_control(SetControlRequest {
                agent_id: AGENT.into(),
                held_by_user,
            })
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn set_control_alone_does_not_let_viewer_input_through() {
    let guard = SigningKey::generate("g1");
    let mut d = serve(trusted(&guard, unix_now())).await;
    let mut viewer = d.open().await;
    d.set_control(true).await;
    assert!(
        !viewer.key_passes(String::new()).await,
        "SetControl alone let a key event through"
    );
}

#[tokio::test]
async fn a_valid_control_token_lets_input_through_only_while_held() {
    let (guard, now) = (SigningKey::generate("g1"), unix_now());
    let mut d = serve(trusted(&guard, now)).await;
    let mut viewer = d.open().await;
    d.set_control(true).await;
    assert!(!viewer.key_passes(String::new()).await);
    let token = control_token(&guard, AGENT, now + 60);
    assert!(viewer.key_passes(token).await, "the token's own message");
    assert!(viewer.key_passes(String::new()).await, "a later message");
    d.set_control(false).await;
    assert!(!viewer.key_passes(String::new()).await);
}

#[tokio::test]
async fn expired_foreign_agent_unknown_key_or_action_tokens_grant_nothing() {
    let (guard, now) = (SigningKey::generate("g1"), unix_now());
    let unknown = SigningKey::generate("g2");
    let mut d = serve(trusted(&guard, now)).await;
    let mut viewer = d.open().await;
    d.set_control(true).await;
    for token in [
        control_token(&guard, AGENT, now - 10),
        control_token(&guard, OTHER_AGENT, now + 60),
        control_token(&unknown, AGENT, now + 60),
        action_token(&guard, now),
        "v4.public.garbage".to_string(),
    ] {
        assert!(!viewer.key_passes(token).await);
    }
}

#[tokio::test]
async fn a_control_token_on_one_stream_does_not_open_another() {
    let (guard, now) = (SigningKey::generate("g1"), unix_now());
    let mut d = serve(trusted(&guard, now)).await;
    let mut holder = d.open().await;
    let mut other = d.open().await;
    d.set_control(true).await;
    assert!(
        holder
            .key_passes(control_token(&guard, AGENT, now + 60))
            .await
    );
    assert!(!other.key_passes(String::new()).await);
    assert!(holder.key_passes(String::new()).await);
}
