//! Test helpers: a tiny scripted HTTP server and a raw request client.

use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use exec_token::{mint, Claims, Destination, KeySet, SigningKey};
use guard_proto::guard::v1::KeySet as ProtoKeySet;
use token_verify::keys::KeyState;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::addr::HostLookup;
use crate::credentials::{CredError, Credential, CredentialStore};
use crate::proxy::{serve, serve_vm, ProxyConfig, ProxyState};
use crate::vm::route_select::Route;

/// Fake DNS: fixed answers, never touches the network.
pub struct MapLookup(pub HashMap<String, Vec<IpAddr>>);

impl MapLookup {
    /// Builds a lookup from `(name, ip)` pairs.
    pub fn of(entries: &[(&str, &str)]) -> Arc<Self> {
        let mut map: HashMap<String, Vec<IpAddr>> = HashMap::new();
        for (name, ip) in entries {
            map.entry((*name).to_string())
                .or_default()
                .push(ip.parse().unwrap());
        }
        Arc::new(Self(map))
    }
}

#[tonic::async_trait]
impl HostLookup for MapLookup {
    async fn lookup(&self, host: &str) -> io::Result<Vec<IpAddr>> {
        self.0
            .get(host)
            .cloned()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "nxdomain"))
    }
}

/// Starts a server that accepts connections and never answers.
pub async fn silent_server() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let mut held = Vec::new();
        loop {
            let (s, _) = listener.accept().await.unwrap();
            held.push(s);
        }
    });
    addr
}

/// Requests received by a fake server (raw text).
pub type Log = Arc<Mutex<Vec<String>>>;

fn header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4)
}

fn content_length(head: &str) -> usize {
    let lower = head.to_ascii_lowercase();
    let rest = lower.split("content-length:").nth(1);
    let value = rest.and_then(|r| r.lines().next());
    value.and_then(|v| v.trim().parse().ok()).unwrap_or(0)
}

async fn read_request(stream: &mut TcpStream) -> String {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        if let Some(end) = header_end(&buf) {
            let head = String::from_utf8_lossy(&buf[..end]).to_string();
            if buf.len() >= end + content_length(&head) {
                break;
            }
        }
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    String::from_utf8_lossy(&buf).to_string()
}

/// Builds a raw HTTP/1.1 response.
pub fn http_response(status: &str, headers: &str, body: &str) -> String {
    let len = body.len();
    format!(
        "HTTP/1.1 {status}\r\n{headers}Content-Length: {len}\r\nConnection: close\r\n\r\n{body}"
    )
}

/// Starts a server answering every request with `respond(request_text)`.
pub async fn fake_server<F>(respond: F) -> (SocketAddr, Log)
where
    F: Fn(&str) -> String + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let log: Log = Arc::default();
    let (log2, respond) = (log.clone(), Arc::new(respond));
    tokio::spawn(async move {
        loop {
            let (mut s, _) = listener.accept().await.unwrap();
            let req = read_request(&mut s).await;
            let resp = respond(&req);
            log2.lock().unwrap().push(req);
            let _ = s.write_all(resp.as_bytes()).await;
            let _ = s.shutdown().await;
        }
    });
    (addr, log)
}

/// Sends raw text and returns (status code, full response text).
pub async fn raw(addr: SocketAddr, request: &str) -> (u16, String) {
    let mut s = TcpStream::connect(addr).await.unwrap();
    s.write_all(request.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let _ = s.read_to_end(&mut buf).await;
    let text = String::from_utf8_lossy(&buf).to_string();
    let status = text.split_whitespace().nth(1).and_then(|c| c.parse().ok());
    (status.unwrap_or(0), text)
}

pub const SECRET: &str = "Bearer sekret";

/// Credential lookups seen by the store: `(uid, handle)`.
pub type Calls = Arc<Mutex<Vec<(String, String)>>>;

/// Host routes served by [`MemStore`], keyed by `(uid, host)`.
pub type HostRoutes = HashMap<(String, String), Vec<Route>>;

pub struct MemStore(HashMap<(String, String), String>, Calls, HostRoutes);

#[tonic::async_trait]
impl CredentialStore for MemStore {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError> {
        let key = (uid.to_string(), handle.to_string());
        self.1.lock().unwrap().push(key.clone());
        let value = self.0.get(&key).ok_or(CredError::NotOwned)?;
        Ok(Credential {
            header: "Authorization".into(),
            value: value.clone(),
        })
    }

    async fn host_routes(&self, uid: &str, host: &str) -> Result<Vec<Route>, CredError> {
        let key = (uid.to_string(), host.to_string());
        Ok(self.2.get(&key).cloned().unwrap_or_default())
    }
}

pub struct Harness {
    pub proxy: SocketAddr,
    /// Guest-VM listener sharing the same state.
    pub vm: SocketAddr,
    pub upstream: SocketAddr,
    pub log: Log,
    pub calls: Calls,
    pub sk: SigningKey,
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// Config for tests: the local upstream is explicitly allowlisted as private
/// (as `EGRESS_PRIVATE_HOST_ALLOWLIST=127.0.0.1:<port>` would be), and DNS
/// is a fake that knows no names.
pub fn test_config(upstream: SocketAddr) -> ProxyConfig {
    ProxyConfig {
        private_allowlist: [
            format!("127.0.0.1:{}", upstream.port()),
            format!("internal.test:{}", upstream.port()),
        ]
        .into(),
        lookup: MapLookup::of(&[]),
        ..ProxyConfig::default()
    }
}

pub fn default_reply(_: &str) -> String {
    let hdr =
        format!("X-Leak: {SECRET}\r\nX-Ok: yes\r\nX-Resp-Hop: z\r\nConnection: x-resp-hop\r\n");
    http_response("200 OK", &hdr, "ok")
}

pub async fn start(with_keys: bool) -> Harness {
    start_cfg(with_keys, |_| {}).await
}

pub async fn start_cfg(with_keys: bool, tweak: impl FnOnce(&mut ProxyConfig)) -> Harness {
    start_with(default_reply, with_keys, tweak).await
}

pub async fn start_with<F>(
    reply: F,
    with_keys: bool,
    tweak: impl FnOnce(&mut ProxyConfig),
) -> Harness
where
    F: Fn(&str) -> String + Send + Sync + 'static,
{
    let (upstream, log) = fake_server(reply).await;
    launch(upstream, log, with_keys, tweak).await
}

pub async fn launch(
    upstream: SocketAddr,
    log: Log,
    with_keys: bool,
    tweak: impl FnOnce(&mut ProxyConfig),
) -> Harness {
    let sk = SigningKey::generate("k1");
    let keys = Arc::new(KeyState::new());
    if with_keys {
        let mut set = KeySet::new();
        set.insert("k1", &sk.public_key_bytes(), 0, now() + 3600);
        keys.replace(set, ProtoKeySet::default());
    }
    let owner = ("u1".to_string(), "h".to_string());
    let creds = HashMap::from([(owner, SECRET.to_string())]);
    let allow = ProxyState::parse_allowlist("127.0.0.1");
    let calls = Calls::default();
    let store = MemStore(creds, calls.clone(), HostRoutes::new());
    let mut config = test_config(upstream);
    tweak(&mut config);
    let state = ProxyState::with_config(keys, Arc::new(store), allow, config);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = listener.local_addr().unwrap();
    let vm_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let vm = vm_listener.local_addr().unwrap();
    let state = Arc::new(state);
    tokio::spawn(serve(listener, state.clone()));
    tokio::spawn(serve_vm(vm_listener, state));
    Harness {
        proxy,
        vm,
        upstream,
        log,
        calls,
        sk,
    }
}

impl Harness {
    pub fn token(&self, jti: &str, uid: &str, n: u32) -> String {
        self.token_with(jti, uid, n, |_| {})
    }

    pub fn token_with(
        &self,
        jti: &str,
        uid: &str,
        n: u32,
        tweak: impl FnOnce(&mut Claims),
    ) -> String {
        let mut claims = Claims {
            jti: jti.into(),
            iss: "policy-guard".into(),
            aud: "egress-proxy".into(),
            sub: "agent".into(),
            uid: uid.into(),
            tid: "t".into(),
            ah: "h".into(),
            bh: None,
            dst: Destination {
                scheme: "http".into(),
                host: "127.0.0.1".into(),
                port: self.upstream.port(),
                method: "GET".into(),
                path_prefix: "/v1".into(),
            },
            cred: "h".into(),
            iat: now(),
            exp: now() + 30,
            n,
            rd: None,
        };
        tweak(&mut claims);
        mint(&self.sk, &claims).unwrap()
    }

    /// Token-bearing GET of `path` on `host` (the Host/URL authority is `host:port`).
    pub fn get_at(&self, host: &str, path: &str, token: &str) -> String {
        let port = self.upstream.port();
        format!(
            "GET http://{host}:{port}{path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\
             X-Execution-Token: {token}\r\n\r\n"
        )
    }

    pub fn get(&self, token: Option<&str>) -> String {
        let url = format!("http://127.0.0.1:{}/v1/x", self.upstream.port());
        let tok = token.map_or(String::new(), |t| format!("X-Execution-Token: {t}\r\n"));
        format!(
            "GET {url} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\
             Authorization: Bearer caller-auth\r\n{tok}\r\n"
        )
    }
}
