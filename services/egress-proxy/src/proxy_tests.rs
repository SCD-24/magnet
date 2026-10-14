//! End-to-end proxy tests with a local upstream and in-memory credentials.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use exec_token::{mint, Claims, Destination, KeySet, SigningKey};
use tokio::net::TcpListener;

use crate::credentials::{CredError, Credential, CredentialStore};
use crate::keys::KeyState;
use crate::proxy::{serve, ProxyState};
use crate::test_util::{fake_server, http_response, raw, Log};

const SECRET: &str = "Bearer sekret";

struct MemStore(HashMap<(String, String), String>);

#[tonic::async_trait]
impl CredentialStore for MemStore {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError> {
        let key = (uid.to_string(), handle.to_string());
        let value = self.0.get(&key).ok_or(CredError::NotOwned)?;
        Ok(Credential {
            header: "Authorization".into(),
            value: value.clone(),
        })
    }
}

struct Harness {
    proxy: SocketAddr,
    upstream: SocketAddr,
    log: Log,
    sk: SigningKey,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

async fn start(with_keys: bool) -> Harness {
    let reply = |_: &str| {
        let hdr =
            format!("X-Leak: {SECRET}\r\nX-Ok: yes\r\nX-Resp-Hop: z\r\nConnection: x-resp-hop\r\n");
        http_response("200 OK", &hdr, "ok")
    };
    let (upstream, log) = fake_server(reply).await;
    let sk = SigningKey::generate("k1");
    let keys = Arc::new(KeyState::new());
    if with_keys {
        let mut set = KeySet::new();
        set.insert("k1", &sk.public_key_bytes(), 0, now() + 3600);
        keys.replace(set);
    }
    let owner = ("u1".to_string(), "h".to_string());
    let creds = HashMap::from([(owner, SECRET.to_string())]);
    let allow = ProxyState::parse_allowlist("127.0.0.1");
    let state = ProxyState::new(keys, Arc::new(MemStore(creds)), allow);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = listener.local_addr().unwrap();
    tokio::spawn(serve(listener, Arc::new(state)));
    Harness {
        proxy,
        upstream,
        log,
        sk,
    }
}

impl Harness {
    fn token(&self, jti: &str, uid: &str, n: u32) -> String {
        let claims = Claims {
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
        };
        mint(&self.sk, &claims).unwrap()
    }

    fn get(&self, token: Option<&str>) -> String {
        let url = format!("http://127.0.0.1:{}/v1/x", self.upstream.port());
        let tok = token.map_or(String::new(), |t| format!("X-Execution-Token: {t}\r\n"));
        format!(
            "GET {url} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\
             Authorization: Bearer caller-auth\r\n{tok}\r\n"
        )
    }
}

#[tokio::test]
async fn valid_token_forwards_with_injected_credential() {
    let h = start(true).await;
    let req = h.get(Some(&h.token("j1", "u1", 1)));
    let (status, text) = raw(h.proxy, &req).await;
    assert_eq!(status, 200, "{text}");
    let up = h.log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(up.contains("authorization: bearer sekret"));
    assert!(!up.contains("caller-auth"));
    assert!(!up.contains("x-execution-token"));
    assert!(!text.contains("sekret"));
    assert!(text.to_ascii_lowercase().contains("x-ok: yes"));
}

#[tokio::test]
async fn replay_is_refused() {
    let h = start(true).await;
    let req = h.get(Some(&h.token("j2", "u1", 1)));
    assert_eq!(raw(h.proxy, &req).await.0, 200);
    let (status, text) = raw(h.proxy, &req).await;
    assert_eq!(status, 403);
    assert!(text.contains(r#"{"reason":"token_replayed"}"#));
    assert_eq!(h.log.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn credential_of_another_user_is_refused() {
    let h = start(true).await;
    let req = h.get(Some(&h.token("j3", "u2", 1)));
    let (status, text) = raw(h.proxy, &req).await;
    assert_eq!(status, 403);
    assert!(text.contains("credential_not_owned"));
    assert!(h.log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn tokenless_allowlisted_get_has_no_credentials() {
    let h = start(true).await;
    let (status, _) = raw(h.proxy, &h.get(None)).await;
    assert_eq!(status, 200);
    let up = h.log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(!up.contains("authorization"));
}

#[tokio::test]
async fn tokenless_strips_cookie_and_connection_nominated_headers() {
    let h = start(true).await;
    let url = format!("http://127.0.0.1:{}/v1/x", h.upstream.port());
    let req = format!(
        "GET {url} HTTP/1.1\r\nHost: x\r\nConnection: close, X-Req-Hop\r\n\
         Cookie: sid=1\r\nX-Req-Hop: v\r\n\r\n"
    );
    let (status, text) = raw(h.proxy, &req).await;
    assert_eq!(status, 200);
    let up = h.log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(!up.contains("cookie"));
    assert!(!up.contains("x-req-hop"));
    let lower = text.to_ascii_lowercase();
    assert!(!lower.contains("x-resp-hop"));
    assert!(lower.contains("x-ok: yes"));
}

#[tokio::test]
async fn tokenless_refusals() {
    let h = start(true).await;
    let url = format!("http://127.0.0.1:{}/v1/x", h.upstream.port());
    let tail = "Host: x\r\nContent-Length: 1\r\nConnection: close\r\n\r\nz";
    let post = format!("POST {url} HTTP/1.1\r\n{tail}");
    let other = "GET http://example.invalid/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n";
    for req in [post.as_str(), other] {
        let (status, text) = raw(h.proxy, req).await;
        assert_eq!(status, 403);
        assert!(text.contains("token_missing"));
    }
    assert!(h.log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn connect_and_relative_uri_are_rejected() {
    let h = start(true).await;
    let connect = "CONNECT 127.0.0.1:80 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n";
    assert_eq!(raw(h.proxy, connect).await.0, 405);
    let rel = "GET /v1 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n";
    assert_eq!(raw(h.proxy, rel).await.0, 400);
}

#[tokio::test]
async fn no_key_set_fails_closed() {
    let h = start(false).await;
    let req = h.get(Some(&h.token("j4", "u1", 1)));
    let (status, text) = raw(h.proxy, &req).await;
    assert_eq!(status, 403);
    assert!(text.contains("token_invalid"));
    assert!(h.log.lock().unwrap().is_empty());
}
