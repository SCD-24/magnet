//! Absolute-form HTTP forward proxy enforcing execution tokens.
//!
//! Failure statuses: policy refusals are 403 `{"reason": ...}` (including
//! `destination_private` and `credential_host_mismatch`); a credential store
//! failure is 502 `credential_unavailable` (fail closed); an upstream timeout
//! is 504 `upstream_timeout`; an oversized upstream response is 502
//! `response_too_large`; `CONNECT` is 405; relative request targets are 400.
//! The guest-VM listener (CONNECT tunnels, no credentials) lives in `vm_serve`;
//! `vm_intercept` terminates TLS for VM users' hosts that have a secret;
//! `vm_tls` lets only computer-runtime onto that listener, over mTLS.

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

/// Default proxy listen port (`PORT_PROXY`).
pub const DEFAULT_PROXY_PORT: u16 = 4212;
/// Env var with the comma-separated read-only host allowlist.
pub const ALLOWLIST_ENV: &str = "EGRESS_READONLY_ALLOWLIST";
/// Env var with the comma-separated `host:port` private destination allowlist.
pub const PRIVATE_ALLOWLIST_ENV: &str = "EGRESS_PRIVATE_HOST_ALLOWLIST";
/// Env var with the comma-separated `host:port` private allowlist of the VM path.
pub const VM_PRIVATE_ALLOWLIST_ENV: &str = "EGRESS_VM_PRIVATE_HOST_ALLOWLIST";
/// Env var with the absolute path of a PEM file of extra upstream root CAs.
pub const EXTRA_CA_ENV: &str = "EGRESS_EXTRA_CA_CERTS";
/// Env var with the connect timeout in milliseconds.
pub const CONNECT_TIMEOUT_ENV: &str = "EGRESS_CONNECT_TIMEOUT_MS";
/// Env var with the total upstream budget in milliseconds (all redirect hops
/// and the relayed body together, not per hop). Callers must keep their own
/// deadline strictly above this (connector-runner reads the same env name and
/// uses it + 2 s) so the proxy answers first with its own reason.
pub const UPSTREAM_TIMEOUT_ENV: &str = "EGRESS_UPSTREAM_TIMEOUT_MS";
/// Env var with the maximum relayed response size in bytes.
pub const MAX_RESPONSE_ENV: &str = "EGRESS_MAX_RESPONSE_BYTES";
/// Env var with `handle=host` credential host pins.
pub const CRED_PINS_ENV: &str = "EGRESS_CRED_HOST_PINS";
/// Env var with the keep-alive idle / header read timeout in milliseconds.
pub const IDLE_TIMEOUT_ENV: &str = "EGRESS_IDLE_TIMEOUT_MS";
/// Default idle / header read timeout.
const DEFAULT_IDLE_TIMEOUT_MS: u64 = 60_000;
/// Default connect timeout.
const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 5_000;
/// Default total upstream budget. Callers' deadlines must stay strictly above
/// it (connector-runner's `web_fetch` uses it + 2 s).
const DEFAULT_UPSTREAM_TIMEOUT_MS: u64 = 20_000;
/// Default response size cap (5 MiB).
const DEFAULT_MAX_RESPONSE_BYTES: u64 = 5 * 1024 * 1024;
/// Largest request body accepted (it is buffered to check `bh`).
const MAX_BODY_BYTES: usize = 10 * 1024 * 1024;
/// Pause after an `accept` error.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// Start of any PEM block.
const PEM_BEGIN: &str = "-----BEGIN ";
/// Label of the only PEM block `EGRESS_EXTRA_CA_CERTS` may hold.
const CERT_LABEL: &str = "CERTIFICATE-----";

/// Egress hardening settings.
#[derive(Clone)]
pub struct ProxyConfig {
    /// Connect timeout.
    pub connect_timeout: Duration,
    /// Total budget for one proxied request: all followed redirect hops and
    /// relaying the body share this single deadline. Callers must keep their
    /// own deadline strictly above it (connector-runner uses it + 2 s margin).
    pub upstream_timeout: Duration,
    /// Largest response body relayed.
    pub max_response_bytes: u64,
    /// Exact `host:port` entries allowed to be private.
    pub private_allowlist: HashSet<String>,
    /// Credential handle → the only host it may be sent to (lower-case).
    pub cred_pins: HashMap<String, String>,
    /// Name lookup (injectable; tests never use real DNS).
    pub lookup: Arc<dyn HostLookup>,
    /// Time a connection may sit without delivering a complete request head
    /// (also closes idle keep-alive connections).
    pub idle_timeout: Duration,
    /// Guest-VM listener settings.
    pub vm: VmConfig,
    /// Exact `host:port` entries the VM path may reach privately, read from
    /// `EGRESS_VM_PRIVATE_HOST_ALLOWLIST` (`EGRESS_PRIVATE_HOST_ALLOWLIST` does
    /// not apply); empty unless set.
    pub vm_private_allowlist: HashSet<String>,
    /// Roots trusted by every upstream client in addition to the built-in web
    /// roots, read from `EGRESS_EXTRA_CA_CERTS`; empty unless set.
    pub extra_ca_roots: Vec<CertificateDer<'static>>,
    /// Test only: VM traffic to this name is dialed at this address once
    /// every policy check passed (loopback test upstreams sit on random ports).
    #[cfg(test)]
    pub vm_test_route: Option<(String, SocketAddr)>,
    /// Test only: extra root (PEM) the VM egress clients trust, for the local
    /// TLS upstream.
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

/// Loads the certificates of the PEM file at `path`.
///
/// # Errors
/// Fails if the file cannot be read, holds a PEM block that is not a
/// certificate (a private key above all), or holds no certificate. Messages
/// never include file contents.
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
    /// Reads the configuration from the process environment.
    ///
    /// # Errors
    /// Fails on a malformed value (the service must not start).
    pub fn from_env() -> Result<Self, String> {
        Self::from_vars(&|k| std::env::var(k).ok())
    }

    /// Reads the configuration through `get`.
    ///
    /// # Errors
    /// Fails on a malformed value.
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

    /// Roots an upstream client trusts: the bundled web roots, `extra_ca_roots`
    /// and, on the VM path in tests, the local upstream's root.
    ///
    /// # Errors
    /// Fails if rustls refuses one of the added roots.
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
    /// Turns TLS interception off, for a proxy with no Vault store: it has no
    /// secrets to inject. Returns true if a CA was configured and is dropped.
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

/// Shared proxy state.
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
    /// Creates state sharing `keys` with the gRPC publisher, with default
    /// limits and no private destinations.
    ///
    /// # Panics
    /// Panics if the HTTP client cannot be built.
    #[must_use]
    pub fn new(
        keys: Arc<KeyState>,
        creds: Arc<dyn CredentialStore>,
        allowlist: HashSet<String>,
    ) -> Self {
        Self::with_config(keys, creds, allowlist, ProxyConfig::default())
    }

    /// Creates state with explicit hardening settings.
    ///
    /// # Panics
    /// Panics if the HTTP client cannot be built.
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

    /// Parses a comma-separated host list (exact match ignoring case and one
    /// trailing dot).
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

/// True if the credential handle is pinned to a different host than the
/// token's destination (checked before any credential store access).
fn pin_mismatch(state: &ProxyState, handle: &str, host: &str) -> bool {
    state
        .cred_pins
        .get(handle)
        .is_some_and(|pin| normalize_host(pin) != normalize_host(host))
}

/// The `sub` of a token the Guard signs for itself (MCP introspection): no agent behind it.
const SYSTEM_SUBJECT: &str = "00000000000000000000000000";

/// Whether the agent the token was signed for may use the user secret `claims.cred` names: the
/// host's route for that handle must be for all agents or list `claims.sub` (the gate of
/// [`crate::vm::route_select::eligible`]), and the token's path must lie under one of the route's
/// path prefixes ([`path_within_prefixes`], the VM path's matcher): the Guard checks both before it
/// signs, and this is the second check. Only a `user.` handle is checked; `conn.` handles and the
/// Guard's own tokens are not. A user handle with no route on the host fails closed, and so does an
/// index that cannot be read.
///
/// # Errors
/// `NotAttached` when the route does not list the agent, `PrefixMismatch` when the path is outside
/// the route's prefixes, `NotOwned` when the host has no such
/// route; the store's error otherwise.
// Windows are deliberately not checked here: the Guard checks them before it signs the token (README, Secret windows).
///
/// Note (#45 G1): this check uses plain `eligible`, so it does not look at `ask_each_time`. The
/// token path relies on the Guard's `window_gate` (per task, on any VM) before it signs the token;
/// the Guard is the only token minter. Do not mint tokens elsewhere without the same window check.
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

/// Handles one proxied request.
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

/// Accepts connections on the service listener forever.
pub async fn serve(listener: TcpListener, state: Arc<ProxyState>) {
    vm_serve::serve_service(listener, state).await;
}
