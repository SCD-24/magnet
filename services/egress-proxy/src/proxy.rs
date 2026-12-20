use std::collections::{HashMap, HashSet};
#[cfg(test)]
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use exec_token::Claims;
use http::request::Parts;
use http::{Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use rustls::RootCertStore;
use service_kit::host::normalize_host;
use service_kit::http_client;
use tokio::net::TcpListener;

use crate::addr::{
    parse_private_allowlist, HostLookup, OpenResolver, PublicResolver, SystemLookup,
};
use crate::credentials::{
    parse_cred_pins, CredError, CredentialRecord, CredentialStore, USER_HANDLE_PREFIX,
};
use crate::decision::SECRET_WINDOW_UNAVAILABLE;
use crate::forward::{forward, json_reason, Egress, ProxyBody};
use crate::token::{verify_request, Reason, ReplayCache, TOKEN_HEADER};
use crate::vm::route_select::{eligible, path_within_prefixes};
use crate::vm::VmConfig;
use token_verify::keys::KeyState;

mod caller;
mod git_push;
#[cfg(test)]
mod git_push_tests;
#[cfg(test)]
mod host_match_tests;
mod vm_cred_cache;
#[cfg(test)]
mod vm_cred_cache_tests;
#[cfg(test)]
mod vm_dev_rules_push_tests;
#[cfg(test)]
mod vm_dev_rules_tests;
#[cfg(test)]
mod vm_gate_tests;
mod vm_intercept;
#[cfg(test)]
mod vm_intercept_tests;
#[cfg(test)]
mod vm_placement_tests;
#[cfg(test)]
mod vm_placement_unknown_tests;
mod vm_plain;
mod vm_registry;
mod vm_serve;
#[cfg(test)]
mod vm_tests;
mod vm_tls;
#[cfg(test)]
mod vm_tls_tests;
mod vm_tunnel;
#[cfg(test)]
mod vm_windows_tests;
#[cfg(test)]
mod vm_withheld_tests;

pub use caller::Caller;
#[cfg(test)]
pub(crate) use vm_serve::serve_vm;
pub use vm_tls::{serve_vm_mtls, vm_tls_acceptor};

pub const DEFAULT_PROXY_PORT: u16 = 4212;
pub const ALLOWLIST_ENV: &str = "EGRESS_READONLY_ALLOWLIST";
pub const PRIVATE_ALLOWLIST_ENV: &str = "EGRESS_PRIVATE_HOST_ALLOWLIST";
pub const VM_PRIVATE_ALLOWLIST_ENV: &str = "EGRESS_VM_PRIVATE_HOST_ALLOWLIST";
pub const EXTRA_CA_ENV: &str = "EGRESS_EXTRA_CA_CERTS";
pub const CONNECT_TIMEOUT_ENV: &str = "EGRESS_CONNECT_TIMEOUT_MS";
pub const UPSTREAM_TIMEOUT_ENV: &str = "EGRESS_UPSTREAM_TIMEOUT_MS";
pub const MAX_RESPONSE_ENV: &str = "EGRESS_MAX_RESPONSE_BYTES";
pub const CRED_PINS_ENV: &str = "EGRESS_CRED_HOST_PINS";
pub const IDLE_TIMEOUT_ENV: &str = "EGRESS_IDLE_TIMEOUT_MS";
const DEFAULT_IDLE_TIMEOUT_MS: u64 = 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 5_000;
const DEFAULT_UPSTREAM_TIMEOUT_MS: u64 = 20_000;
const DEFAULT_MAX_RESPONSE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_BODY_BYTES: usize = 10 * 1024 * 1024;
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

const PEM_BEGIN: &str = "-----BEGIN ";
const CERT_LABEL: &str = "CERTIFICATE-----";

#[derive(Clone)]
pub struct ProxyConfig {
    pub connect_timeout: Duration,
    pub upstream_timeout: Duration,
    pub max_response_bytes: u64,
    pub private_allowlist: HashSet<String>,
    pub cred_pins: HashMap<String, String>,
    pub lookup: Arc<dyn HostLookup>,
    pub idle_timeout: Duration,
    pub vm: VmConfig,
    pub vm_private_allowlist: HashSet<String>,
    pub extra_ca_roots: Vec<CertificateDer<'static>>,
    #[cfg(test)]
    pub vm_test_route: Option<(String, SocketAddr)>,
    #[cfg(test)]
    pub vm_test_upstream_root: Option<Vec<u8>>,
}

impl Default for ProxyConfig {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_millis(DEFAULT_CONNECT_TIMEOUT_MS),
            upstream_timeout: Duration::from_millis(DEFAULT_UPSTREAM_TIMEOUT_MS),
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
            private_allowlist: HashSet::new(),
            cred_pins: HashMap::new(),
            lookup: Arc::new(SystemLookup),
            idle_timeout: Duration::from_millis(DEFAULT_IDLE_TIMEOUT_MS),
            vm: VmConfig::from_vars(|_| None).expect("VM defaults parse"),
            vm_private_allowlist: HashSet::new(),
            extra_ca_roots: Vec::new(),
            #[cfg(test)]
            vm_test_route: None,
            #[cfg(test)]
            vm_test_upstream_root: None,
        }
    }
}

fn positive(get: &dyn Fn(&str) -> Option<String>, key: &str, default: u64) -> Result<u64, String> {
    match get(key) {
        None => Ok(default),
        Some(raw) => match raw.trim().parse::<u64>() {
            Ok(v) if v > 0 => Ok(v),
            _ => Err(format!("{key} must be a positive integer")),
        },
    }
}

fn load_extra_roots(path: &str) -> Result<Vec<CertificateDer<'static>>, String> {
    let pem = std::fs::read_to_string(path).map_err(|e| format!("cannot read {path}: {e}"))?;
    let foreign = pem
        .lines()
        .filter_map(|l| l.trim().strip_prefix(PEM_BEGIN))
        .find(|label| *label != CERT_LABEL);
    if let Some(label) = foreign {
        let label = label.trim_end_matches('-');
        return Err(format!(
            "{path} holds a non-certificate PEM block ({label})"
        ));
    }
    let certs = CertificateDer::pem_slice_iter(pem.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("{path} is not valid PEM certificates: {e}"))?;
    if certs.is_empty() {
        return Err(format!("{path} holds no certificate"));
    }
    Ok(certs)
}

impl ProxyConfig {
    pub fn from_env() -> Result<Self, String> {
        Self::from_vars(&|k| std::env::var(k).ok())
    }

    pub fn from_vars(get: &dyn Fn(&str) -> Option<String>) -> Result<Self, String> {
        let connect = positive(get, CONNECT_TIMEOUT_ENV, DEFAULT_CONNECT_TIMEOUT_MS)?;
        let upstream = positive(get, UPSTREAM_TIMEOUT_ENV, DEFAULT_UPSTREAM_TIMEOUT_MS)?;
        let max = positive(get, MAX_RESPONSE_ENV, DEFAULT_MAX_RESPONSE_BYTES)?;
        let private = get(PRIVATE_ALLOWLIST_ENV).unwrap_or_default();
        let vm_private = get(VM_PRIVATE_ALLOWLIST_ENV).unwrap_or_default();
        let pins = get(CRED_PINS_ENV).unwrap_or_default();
        let idle = positive(get, IDLE_TIMEOUT_ENV, DEFAULT_IDLE_TIMEOUT_MS)?;
        let extra = get(EXTRA_CA_ENV).filter(|p| !p.trim().is_empty());
        Ok(Self {
            connect_timeout: Duration::from_millis(connect),
            upstream_timeout: Duration::from_millis(upstream),
            max_response_bytes: max,
            private_allowlist: parse_private_allowlist(&private)
                .map_err(|e| format!("{PRIVATE_ALLOWLIST_ENV}: {e}"))?,
            cred_pins: parse_cred_pins(&pins).map_err(|e| format!("{CRED_PINS_ENV}: {e}"))?,
            idle_timeout: Duration::from_millis(idle),
            vm: VmConfig::from_vars(get)?,
            vm_private_allowlist: parse_private_allowlist(&vm_private)
                .map_err(|e| format!("{VM_PRIVATE_ALLOWLIST_ENV}: {e}"))?,
            extra_ca_roots: match extra {
                Some(path) => {
                    load_extra_roots(&path).map_err(|e| format!("{EXTRA_CA_ENV}: {e}"))?
                }
                None => Vec::new(),
            },
            ..Self::default()
        })
    }

    pub(crate) fn upstream_roots(&self, vm: bool) -> Result<RootCertStore, rustls::Error> {
        let mut roots = http_client::web_roots();
        let test_root = if vm { vm_serve::test_root(self) } else { None };
        for der in self.extra_ca_roots.iter().cloned().chain(test_root) {
            roots.add(der)?;
        }
        Ok(roots)
    }

    fn client(&self, public: bool, vm: bool) -> Result<reqwest::Client, String> {
        let roots = self.upstream_roots(vm).map_err(|e| e.to_string())?;
        let mut builder = http_client::builder_with_roots(roots)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(self.connect_timeout);
        if vm {
            builder = vm_serve::test_route(self, builder);
        }
        let built = if public {
            let resolver = PublicResolver::new(self.lookup.clone());
            builder.dns_resolver(Arc::new(resolver)).build()
        } else {
            let resolver = OpenResolver::new(self.lookup.clone());
            builder.dns_resolver(Arc::new(resolver)).build()
        };
        built.map_err(|e| e.to_string())
    }
}

impl ProxyConfig {
    pub fn disable_interception(&mut self) -> bool {
        self.vm.ca.take().is_some()
    }

    fn egress(&self, vm: bool, private_allowlist: HashSet<String>) -> Egress {
        Egress {
            public: self.client(true, vm).expect("http client"),
            private: self.client(false, vm).expect("http client"),
            private_allowlist,
            max_response_bytes: if vm {
                self.vm.max_response_bytes
            } else {
                Some(self.max_response_bytes)
            },
            total_timeout: self.upstream_timeout,
            body_idle: vm.then_some(self.vm.tunnel_idle),
        }
    }
}

pub struct ProxyState {
    keys: Arc<KeyState>,
    replay: ReplayCache,
    creds: Arc<dyn CredentialStore>,
    allowlist: HashSet<String>,
    egress: Egress,
    cred_pins: HashMap<String, String>,
    idle_timeout: Duration,
    vm: vm_serve::VmState,
}

impl ProxyState {
    #[must_use]
    pub fn new(
        keys: Arc<KeyState>,
        creds: Arc<dyn CredentialStore>,
        allowlist: HashSet<String>,
    ) -> Self {
        Self::with_config(keys, creds, allowlist, ProxyConfig::default())
    }

    #[must_use]
    pub fn with_config(
        keys: Arc<KeyState>,
        creds: Arc<dyn CredentialStore>,
        allowlist: HashSet<String>,
        config: ProxyConfig,
    ) -> Self {
        let egress = config.egress(false, config.private_allowlist.clone());
        let vm_egress = config.egress(true, config.vm_private_allowlist.clone());
        let vm = vm_serve::VmState::new(&config, vm_egress);
        Self {
            keys,
            replay: ReplayCache::default(),
            creds,
            allowlist,
            egress,
            cred_pins: config.cred_pins,
            idle_timeout: config.idle_timeout,
            vm,
        }
    }

    #[must_use]
    pub fn parse_allowlist(raw: &str) -> HashSet<String> {
        raw.split(',')
            .map(|h| normalize_host(h.trim()))
            .filter(|h| !h.is_empty())
            .collect()
    }
}

fn forbidden(reason: Reason) -> Response<ProxyBody> {
    json_reason(StatusCode::FORBIDDEN, reason.as_str())
}

async fn tokenless(state: &ProxyState, parts: Parts, body: Bytes) -> Response<ProxyBody> {
    let read_only = parts.method == Method::GET || parts.method == Method::HEAD;
    let listed = parts
        .uri
        .host()
        .is_some_and(|h| state.allowlist.contains(&normalize_host(h)));
    if read_only && listed {
        forward(&state.egress, parts, body, None, true, 0, None).await
    } else {
        forbidden(Reason::TokenMissing)
    }
}

fn pin_mismatch(state: &ProxyState, handle: &str, host: &str) -> bool {
    state
        .cred_pins
        .get(handle)
        .is_some_and(|pin| normalize_host(pin) != normalize_host(host))
}

const SYSTEM_SUBJECT: &str = "00000000000000000000000000";

async fn check_attached(state: &ProxyState, claims: &Claims) -> Result<(), CredError> {
    if !claims.cred.starts_with(USER_HANDLE_PREFIX) || claims.sub == SYSTEM_SUBJECT {
        return Ok(());
    }
    let host = normalize_host(&claims.dst.host);
    let routes = state.creds.host_routes(&claims.uid, &host).await?;
    let route = routes.iter().find(|r| r.handle == claims.cred);
    match route {
        Some(r) if !eligible(r, Some(&claims.sub), false) => Err(CredError::NotAttached),
        Some(r) if !path_within_prefixes(r, &host, &claims.dst.path_prefix) => {
            Err(CredError::PrefixMismatch)
        }
        Some(_) => Ok(()),
        None => Err(CredError::NotOwned),
    }
}

async fn resolve_cred(
    state: &ProxyState,
    claims: &Claims,
) -> Result<Option<CredentialRecord>, CredError> {
    if claims.cred.is_empty() {
        return Ok(None);
    }
    check_attached(state, claims).await?;
    let record = state
        .creds
        .resolve_record(&claims.uid, &claims.cred)
        .await?;
    if !record.allows(&claims.dst.host) {
        return Err(CredError::HostMismatch);
    }
    Ok(Some(record))
}

fn cred_failure(err: CredError) -> Response<ProxyBody> {
    match err {
        CredError::NotOwned => forbidden(Reason::CredentialNotOwned),
        CredError::NotAttached => forbidden(Reason::CredentialNotAttached),
        CredError::PrefixMismatch => forbidden(Reason::CredentialPrefixMismatch),
        CredError::Unavailable => json_reason(StatusCode::BAD_GATEWAY, "credential_unavailable"),
        CredError::HostMismatch => forbidden(Reason::CredentialHostMismatch),
        CredError::WindowUnavailable => {
            json_reason(StatusCode::SERVICE_UNAVAILABLE, SECRET_WINDOW_UNAVAILABLE.0)
        }
    }
}

async fn dispatch(state: &ProxyState, parts: Parts, body: Bytes) -> Response<ProxyBody> {
    if !parts.headers.contains_key(TOKEN_HEADER) {
        return tokenless(state, parts, body).await;
    }
    let keys = state.keys.snapshot();
    let verified = verify_request(
        &parts.headers,
        &parts.method,
        &parts.uri,
        &body,
        &keys,
        &state.replay,
        service_kit::unix_now(),
    );
    let claims = match verified {
        Ok(c) => c,
        Err(reason) => return forbidden(reason),
    };
    if pin_mismatch(state, &claims.cred, &claims.dst.host) {
        return forbidden(Reason::CredentialHostMismatch);
    }
    match resolve_cred(state, &claims).await {
        Ok(record) => {
            let rd = claims.rd.unwrap_or(0);
            forward(&state.egress, parts, body, record.as_ref(), false, rd, None).await
        }
        Err(e) => cred_failure(e),
    }
}

pub async fn handle(state: Arc<ProxyState>, req: Request<Incoming>) -> Response<ProxyBody> {
    if req.method() == Method::CONNECT {
        return json_reason(StatusCode::METHOD_NOT_ALLOWED, "connect_not_supported");
    }
    if req.uri().scheme().is_none() || req.uri().authority().is_none() {
        return json_reason(StatusCode::BAD_REQUEST, "absolute_uri_required");
    }
    let (parts, body) = req.into_parts();
    match Limited::new(body, MAX_BODY_BYTES).collect().await {
        Ok(all) => dispatch(&state, parts, all.to_bytes()).await,
        Err(_) => json_reason(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large"),
    }
}

pub async fn serve(listener: TcpListener, state: Arc<ProxyState>) {
    vm_serve::serve_service(listener, state).await;
}
