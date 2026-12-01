//! The `ConnectionCredentials` gRPC service: caller check, input validation, Vault writes.

// `tonic::Status` is the error type fixed by the generated service trait.
#![allow(clippy::result_large_err)]

use std::fmt;
use std::sync::Arc;

use guard_proto::oauth::v1::connection_credentials_server::{
    ConnectionCredentials, ConnectionCredentialsServer,
};
use guard_proto::oauth::v1::{
    ConnectionDeleteCredentialRequest, ConnectionDeleteCredentialResponse,
    ConnectionPutApiKeyRequest, ConnectionPutApiKeyResponse,
};
use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tonic::{Request, Response, Status};

use crate::vault::{safe_id, ApiKeyRecord, CredentialVault, VaultError};

/// The only workload allowed to call this service.
pub const PLATFORM_API_WORKLOAD: &str = "/platform-api";
/// Longest accepted host, header name or scheme.
const MAX_FIELD_LEN: usize = 255;
/// Longest accepted API key.
const MAX_VALUE_LEN: usize = 8192;

/// Refuses every workload except the Platform API.
pub fn check_caller(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == PLATFORM_API_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

pub(crate) fn authorize<T>(request: &Request<T>) -> Result<(), Status> {
    check_caller(&peer_spiffe_id(request)?)
}

pub(crate) fn ids(user_id: &str, connection_id: &str) -> Result<(), Status> {
    if !safe_id(user_id) {
        return Err(Status::invalid_argument("user_id is not a valid id"));
    }
    if !safe_id(connection_id) {
        return Err(Status::invalid_argument("connection_id is not a valid id"));
    }
    Ok(())
}

/// True for HTTP token characters (RFC 9110), bounded length, non-empty.
fn is_token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_FIELD_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// True for a bare `host` or `host:port`: no scheme, path, userinfo or whitespace.
fn is_host(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_FIELD_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':'))
}

/// Header names a connection may never set: hop-by-hop, routing and internal headers.
const BLOCKED_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "te",
    "trailer",
    "upgrade",
    "expect",
    "cookie",
    "x-execution-token",
];

/// True for a blocked header name, case-insensitively, including any `proxy-*` name.
fn is_blocked_header(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    lower.starts_with("proxy-") || BLOCKED_HEADERS.contains(&lower.as_str())
}

/// True for a non-empty key that is a valid header value without control characters.
pub(crate) fn is_key(s: &str) -> bool {
    !s.is_empty() && s.len() <= MAX_VALUE_LEN && !s.chars().any(char::is_control)
}

/// Validates a put request. Errors never echo the key.
fn validate_put(req: &ConnectionPutApiKeyRequest) -> Result<(), Status> {
    ids(&req.user_id, &req.connection_id)?;
    if !is_host(&req.host) {
        return Err(Status::invalid_argument("host is not a valid host"));
    }
    if !is_token(&req.header) {
        return Err(Status::invalid_argument("header is not a header name"));
    }
    if is_blocked_header(&req.header) {
        return Err(Status::invalid_argument("header is not allowed"));
    }
    if !req.scheme.is_empty() && !is_token(&req.scheme) {
        return Err(Status::invalid_argument("scheme is not a valid scheme"));
    }
    if !is_key(&req.value) {
        return Err(Status::invalid_argument("value is not a valid key"));
    }
    Ok(())
}

/// Validates a put request into the record stored in Vault: `value` gets the scheme prefix.
fn api_key_record(req: ConnectionPutApiKeyRequest) -> Result<ApiKeyRecord, Status> {
    validate_put(&req)?;
    let value = if req.scheme.is_empty() {
        req.value
    } else {
        format!("{} {}", req.scheme, req.value)
    };
    Ok(ApiKeyRecord {
        header: req.header,
        value,
        host: req.host,
    })
}

pub(crate) fn vault_status(e: VaultError) -> Status {
    match e {
        VaultError::InvalidId => Status::invalid_argument("invalid id"),
        VaultError::Unavailable => Status::unavailable("credential_store_unavailable"),
    }
}

/// The service implementation over a [`CredentialVault`].
pub struct Broker {
    vault: Arc<dyn CredentialVault>,
}

impl fmt::Debug for Broker {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Broker").finish_non_exhaustive()
    }
}

impl Broker {
    /// Creates the service writing to `vault`.
    #[must_use]
    pub fn new(vault: Arc<dyn CredentialVault>) -> Self {
        Self { vault }
    }

    /// Wraps the service for a tonic server.
    #[must_use]
    pub fn into_server(self) -> ConnectionCredentialsServer<Self> {
        ConnectionCredentialsServer::new(self)
    }

    async fn put(&self, req: ConnectionPutApiKeyRequest) -> Result<(), Status> {
        let (user_id, connection_id) = (req.user_id.clone(), req.connection_id.clone());
        let record = api_key_record(req)?;
        let stored = self.vault.put(&user_id, &connection_id, &record).await;
        stored.map_err(vault_status)?;
        tracing::info!(%user_id, %connection_id, host = %record.host, "connection api key stored");
        Ok(())
    }

    async fn delete(&self, req: ConnectionDeleteCredentialRequest) -> Result<(), Status> {
        ids(&req.user_id, &req.connection_id)?;
        let deleted = self.vault.delete(&req.user_id, &req.connection_id).await;
        deleted.map_err(vault_status)?;
        let (user_id, connection_id) = (&req.user_id, &req.connection_id);
        tracing::info!(%user_id, %connection_id, "connection credential deleted");
        Ok(())
    }
}

#[tonic::async_trait]
impl ConnectionCredentials for Broker {
    async fn put_api_key(
        &self,
        request: Request<ConnectionPutApiKeyRequest>,
    ) -> Result<Response<ConnectionPutApiKeyResponse>, Status> {
        authorize(&request)?;
        self.put(request.into_inner()).await?;
        Ok(Response::new(ConnectionPutApiKeyResponse {}))
    }

    async fn delete_credential(
        &self,
        request: Request<ConnectionDeleteCredentialRequest>,
    ) -> Result<Response<ConnectionDeleteCredentialResponse>, Status> {
        authorize(&request)?;
        self.delete(request.into_inner()).await?;
        Ok(Response::new(ConnectionDeleteCredentialResponse {}))
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::cell::RefCell;
    use std::io::Write;
    use std::sync::{Mutex, Once};

    use tonic::Code;

    use super::*;

    const SECRET: &str = "sk-live-do-not-leak";

    #[derive(Debug, PartialEq, Eq)]
    pub(crate) enum Call {
        Put(String, String, ApiKeyRecord),
        Delete(String, String),
    }

    #[derive(Default)]
    pub(crate) struct FakeVault {
        pub(crate) calls: Mutex<Vec<Call>>,
        fail: bool,
    }

    #[tonic::async_trait]
    impl CredentialVault for FakeVault {
        async fn put(&self, uid: &str, conn: &str, rec: &ApiKeyRecord) -> Result<(), VaultError> {
            let call = Call::Put(uid.into(), conn.into(), rec.clone());
            self.record(call)
        }

        async fn delete(&self, uid: &str, conn: &str) -> Result<(), VaultError> {
            self.record(Call::Delete(uid.into(), conn.into()))
        }
    }

    impl FakeVault {
        fn record(&self, call: Call) -> Result<(), VaultError> {
            self.calls.lock().unwrap().push(call);
            (!self.fail).then_some(()).ok_or(VaultError::Unavailable)
        }
    }

    fn broker(fail: bool) -> (Broker, Arc<FakeVault>) {
        let vault = Arc::new(FakeVault {
            fail,
            ..FakeVault::default()
        });
        (Broker::new(vault.clone()), vault)
    }

    fn put_req() -> ConnectionPutApiKeyRequest {
        ConnectionPutApiKeyRequest {
            user_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV".into(),
            connection_id: "c1".into(),
            host: "api.example.test".into(),
            header: "Authorization".into(),
            scheme: "Bearer".into(),
            value: SECRET.into(),
        }
    }

    fn del_req() -> ConnectionDeleteCredentialRequest {
        ConnectionDeleteCredentialRequest {
            user_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV".into(),
            connection_id: "c1".into(),
        }
    }

    thread_local! {
        static THREAD_LOG: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    struct ThreadLog;

    impl Write for ThreadLog {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            THREAD_LOG.with(|l| l.borrow_mut().extend_from_slice(buf));
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// Installs one global subscriber writing to a per-thread buffer.
    pub(crate) fn capture_logs() {
        static INIT: Once = Once::new();
        INIT.call_once(|| {
            let sub = tracing_subscriber::fmt()
                .with_writer(|| ThreadLog)
                .with_ansi(false)
                .finish();
            tracing::subscriber::set_global_default(sub).expect("no other global subscriber");
        });
    }

    pub(crate) fn captured() -> String {
        THREAD_LOG.with(|l| String::from_utf8_lossy(&l.borrow()).into_owned())
    }

    #[test]
    fn only_the_platform_api_is_allowed() {
        let id = |uri: &str| SpiffeId::parse(uri).unwrap();
        assert!(check_caller(&id("spiffe://magnet.local/platform-api")).is_ok());
        for uri in [
            "spiffe://magnet.local/platform-api/x",
            "spiffe://magnet.local/egress-proxy",
            "spiffe://magnet.local/agent-runtime",
            "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAV",
        ] {
            let err = check_caller(&id(uri)).unwrap_err();
            assert_eq!(err.code(), Code::PermissionDenied, "{uri}");
            assert_eq!(err.message(), "caller_not_allowed");
        }
    }

    #[tokio::test]
    async fn rpcs_without_a_peer_certificate_touch_nothing() {
        let (b, vault) = broker(false);
        let err = b.put_api_key(Request::new(put_req())).await.unwrap_err();
        assert_eq!(err.code(), Code::Unauthenticated);
        let err = b
            .delete_credential(Request::new(del_req()))
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::Unauthenticated);
        assert!(vault.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn put_stores_the_scheme_prefixed_key_for_the_host() {
        let (b, vault) = broker(false);
        b.put(put_req()).await.unwrap();
        let bare = ConnectionPutApiKeyRequest {
            scheme: String::new(),
            connection_id: "c2".into(),
            ..put_req()
        };
        b.put(bare).await.unwrap();
        let rec = |value: String| ApiKeyRecord {
            header: "Authorization".into(),
            value,
            host: "api.example.test".into(),
        };
        let uid = put_req().user_id;
        let want = vec![
            Call::Put(uid.clone(), "c1".into(), rec(format!("Bearer {SECRET}"))),
            Call::Put(uid, "c2".into(), rec(SECRET.into())),
        ];
        assert_eq!(*vault.calls.lock().unwrap(), want);
    }

    #[tokio::test]
    async fn delete_removes_the_connection_credential() {
        let (b, vault) = broker(false);
        b.delete(del_req()).await.unwrap();
        let bad = ConnectionDeleteCredentialRequest {
            connection_id: "a/b".into(),
            ..del_req()
        };
        assert_eq!(
            b.delete(bad).await.unwrap_err().code(),
            Code::InvalidArgument
        );
        let want = vec![Call::Delete(del_req().user_id, "c1".into())];
        assert_eq!(*vault.calls.lock().unwrap(), want);
    }

    #[tokio::test]
    async fn invalid_input_is_rejected_before_vault() {
        let (b, vault) = broker(false);
        let bad: [fn(&mut ConnectionPutApiKeyRequest); 11] = [
            |r| r.user_id.clear(),
            |r| r.user_id = "u/1".into(),
            |r| r.connection_id = "..".into(),
            |r| r.connection_id = "a\\b".into(),
            |r| r.connection_id.clear(),
            |r| r.host.clear(),
            |r| r.host = "evil.test/x".into(),
            |r| r.header.clear(),
            |r| r.header = "Bad Header".into(),
            |r| r.value.clear(),
            |r| r.value = format!("{SECRET}\r\nX: y"),
        ];
        for mutate in bad {
            let mut req = put_req();
            mutate(&mut req);
            let err = b.put(req).await.unwrap_err();
            assert_eq!(err.code(), Code::InvalidArgument);
            assert!(!format!("{err:?}").contains(SECRET), "{err:?}");
        }
        let blocked = [
            "Host",
            "content-length",
            "Transfer-Encoding",
            "CONNECTION",
            "keep-alive",
            "TE",
            "Trailer",
            "upgrade",
            "Expect",
            "Cookie",
            "X-Execution-Token",
            "Proxy-Authorization",
            "proxy-x-custom",
        ];
        for name in blocked {
            let req = ConnectionPutApiKeyRequest {
                header: name.into(),
                ..put_req()
            };
            let err = b.put(req).await.unwrap_err();
            assert_eq!(err.code(), Code::InvalidArgument, "{name}");
            assert!(!format!("{err:?}").contains(SECRET), "{err:?}");
        }
        for name in ["Authorization", "X-Api-Key"] {
            let req = ConnectionPutApiKeyRequest {
                header: name.into(),
                ..put_req()
            };
            assert!(api_key_record(req).is_ok(), "{name}");
        }
        assert!(vault.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn vault_failure_is_unavailable_without_the_key() {
        let (b, _vault) = broker(true);
        let err = b.put(put_req()).await.unwrap_err();
        assert_eq!(err.code(), Code::Unavailable);
        assert!(!format!("{err:?} {err}").contains(SECRET));
        assert_eq!(
            b.delete(del_req()).await.unwrap_err().code(),
            Code::Unavailable
        );
    }

    #[tokio::test]
    async fn logs_and_debug_output_never_contain_the_key() {
        capture_logs();
        let (b, _vault) = broker(false);
        b.put(put_req()).await.unwrap();
        b.delete(del_req()).await.unwrap();
        let logs = captured();
        assert!(logs.contains("connection api key stored"), "{logs}");
        assert!(logs.contains("connection credential deleted"), "{logs}");
        assert!(!logs.contains(SECRET), "{logs}");
        let record = api_key_record(put_req()).unwrap();
        let dbg = format!("{b:?} {record:?}");
        assert!(!dbg.contains(SECRET), "{dbg}");
    }
}
