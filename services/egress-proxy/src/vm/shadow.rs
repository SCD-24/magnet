//! Shadow gate: asks the Policy Guard what it would do with a VM request and
//! logs the answer, refusing nothing and never making the connection wait.
//!
//! Only `shadow` mode observes; `enforce` asks through `gate`. Nothing in this
//! module may refuse or delay a request.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use guard_proto::guard::v1::policy_guard_client::PolicyGuardClient;
use guard_proto::guard::v1::{CheckEgressRequest, EgressDecision};
use service_kit::host::normalize_host;
use service_kit::mtls::MtlsConfig;
use tokio::sync::Semaphore;
use tokio::time::{timeout, Instant};
use tonic::transport::{Channel, Endpoint};
use tonic::{Code, Status};

use super::GateMode;
use super::VmConfig;
use crate::decision::{emit_gate, GateEvent, GateOutcome};

/// Env var with the Policy Guard gRPC URL (https); read only when the gate is on.
pub const GUARD_URL_ENV: &str = "GUARD_URL";
/// Longest a single Guard check may run before it is logged as failed.
pub const CHECK_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a successful answer is reused for the same user, agent and host.
pub const CACHE_TTL: Duration = Duration::from_secs(30);
/// Most answers kept; a full cache of live entries stops storing new ones.
pub const MAX_CACHE_ENTRIES: usize = 1024;
/// Most checks in flight (running or queued as tasks) at once.
pub const MAX_CONCURRENT_CHECKS: usize = 32;

const REASON_ALLOW: &str = "allow";
const REASON_APPROVAL: &str = "approval_required";
const REASON_NO_IDENTITY: &str = "no_agent_identity";
pub(super) const REASON_TIMEOUT: &str = "timeout";
pub(super) const REASON_CAP: &str = "check_cap";
pub(super) const REASON_UNSPECIFIED: &str = "unspecified_decision";
const REASON_OTHER: &str = "grpc_error";

/// The Guard's egress question, abstracted so tests need no network.
#[tonic::async_trait]
pub trait EgressCheck: Send + Sync {
    /// Asks whether `agent_id` of `user_id` may reach `host` without an approval.
    async fn check(
        &self,
        user_id: &str,
        agent_id: &str,
        host: &str,
    ) -> Result<EgressDecision, Status>;
}

/// `CheckEgress` over a lazily connecting mTLS channel.
pub struct GuardCheck {
    pub(super) client: PolicyGuardClient<Channel>,
}

impl GuardCheck {
    /// Builds the client; nothing is dialled until the first check.
    ///
    /// # Errors
    /// Fails when `url` is not an https URL or the TLS material is unusable.
    pub fn connect(url: &str, tls: &MtlsConfig) -> Result<Self, String> {
        let bad = || format!("{GUARD_URL_ENV} must be an https URL");
        let uri = url.parse::<http::Uri>().map_err(|_| bad())?;
        let host = uri.host().filter(|_| uri.scheme_str() == Some("https"));
        let host = host.ok_or_else(bad)?;
        let channel = Endpoint::from_shared(url.to_owned())
            .and_then(|e| e.tls_config(tls.client_tls(host)))
            .map_err(|e| format!("{GUARD_URL_ENV}: {e}"))?
            .connect_lazy();
        Ok(Self {
            client: PolicyGuardClient::new(channel),
        })
    }
}

#[tonic::async_trait]
impl EgressCheck for GuardCheck {
    async fn check(
        &self,
        user_id: &str,
        agent_id: &str,
        host: &str,
    ) -> Result<EgressDecision, Status> {
        let req = CheckEgressRequest {
            user_id: user_id.to_owned(),
            agent_id: agent_id.to_owned(),
            host: host.to_owned(),
            port: 0,
        };
        let resp = self.client.clone().check_egress(req).await?.into_inner();
        Ok(EgressDecision::try_from(resp.decision).unwrap_or(EgressDecision::Unspecified))
    }
}

type Key = (String, String, String);
type Verdict = (GateOutcome, &'static str);
type Sink = Arc<dyn Fn(&GateEvent) + Send + Sync>;

/// Asks the Guard in the background and logs what it would do.
pub struct ShadowChecker {
    backend: Arc<dyn EgressCheck>,
    sink: Sink,
    cache: Mutex<HashMap<Key, (Verdict, Instant)>>,
    permits: Arc<Semaphore>,
}

impl std::fmt::Debug for ShadowChecker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ShadowChecker")
    }
}

pub(super) fn code_reason(code: Code) -> &'static str {
    match code {
        Code::InvalidArgument => "invalid_argument",
        Code::NotFound => "not_found",
        Code::Unavailable => "unavailable",
        Code::PermissionDenied => "permission_denied",
        Code::Unauthenticated => "unauthenticated",
        Code::DeadlineExceeded => REASON_TIMEOUT,
        _ => REASON_OTHER,
    }
}

fn verdict_of(decision: EgressDecision) -> Verdict {
    match decision {
        EgressDecision::Allow => (GateOutcome::WouldAllow, REASON_ALLOW),
        EgressDecision::ApprovalRequired => (GateOutcome::WouldAsk, REASON_APPROVAL),
        EgressDecision::Unspecified => (GateOutcome::CheckFailed, REASON_UNSPECIFIED),
    }
}

impl ShadowChecker {
    /// A checker that logs through `egress.decision`.
    #[must_use]
    pub fn new(backend: Arc<dyn EgressCheck>) -> Self {
        Self::with_sink(backend, Arc::new(emit_gate))
    }

    /// A checker that reports each observation to `sink`.
    #[must_use]
    pub fn with_sink(backend: Arc<dyn EgressCheck>, sink: Sink) -> Self {
        Self {
            backend,
            sink,
            cache: Mutex::new(HashMap::new()),
            permits: Arc::new(Semaphore::new(MAX_CONCURRENT_CHECKS)),
        }
    }

    /// Entries currently cached.
    #[cfg(test)]
    #[must_use]
    pub fn cache_len(&self) -> usize {
        self.lock().len()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<Key, (Verdict, Instant)>> {
        self.cache.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn report(&self, verdict: Verdict, agent_id: &str, host: &str) {
        let (outcome, reason) = verdict;
        (self.sink)(&GateEvent {
            outcome,
            reason,
            agent_id: agent_id.to_owned(),
            host: host.to_owned(),
        });
    }

    /// Logs the Guard's answer for one request without waiting for it. A
    /// missing user or agent id has nothing to ask: logged `would_ask`.
    pub fn observe(self: &Arc<Self>, user: Option<&str>, agent: Option<&str>, host: &str) {
        let host = normalize_host(host);
        let (Some(user), Some(agent)) = (user, agent) else {
            let verdict = (GateOutcome::WouldAsk, REASON_NO_IDENTITY);
            return self.report(verdict, agent.unwrap_or_default(), &host);
        };
        let Ok(permit) = self.permits.clone().try_acquire_owned() else {
            return self.report((GateOutcome::CheckFailed, REASON_CAP), agent, &host);
        };
        let this = self.clone();
        let key = (user.to_owned(), agent.to_owned(), host);
        tokio::spawn(async move {
            let verdict = this.resolve(&key).await;
            this.report(verdict, &key.1, &key.2);
            drop(permit);
        });
    }

    async fn resolve(&self, key: &Key) -> Verdict {
        if let Some(hit) = self.cached(key) {
            return hit;
        }
        let asked = timeout(CHECK_TIMEOUT, self.backend.check(&key.0, &key.1, &key.2)).await;
        let verdict = match asked {
            Err(_) => (GateOutcome::CheckFailed, REASON_TIMEOUT),
            Ok(Err(status)) => (GateOutcome::CheckFailed, code_reason(status.code())),
            Ok(Ok(decision)) => verdict_of(decision),
        };
        if verdict.0 != GateOutcome::CheckFailed {
            self.store(key.clone(), verdict);
        }
        verdict
    }

    fn cached(&self, key: &Key) -> Option<Verdict> {
        let cache = self.lock();
        let (verdict, at) = cache.get(key)?;
        (at.elapsed() < CACHE_TTL).then_some(*verdict)
    }

    /// Keeps `verdict`; a cache still full after dropping expired entries
    /// skips the insert rather than growing.
    fn store(&self, key: Key, verdict: Verdict) {
        let mut cache = self.lock();
        if cache.len() >= MAX_CACHE_ENTRIES {
            cache.retain(|_, (_, at)| at.elapsed() < CACHE_TTL);
        }
        if cache.len() < MAX_CACHE_ENTRIES || cache.contains_key(&key) {
            cache.insert(key, (verdict, Instant::now()));
        }
    }
}

/// Entry point for one VM request: does nothing unless the mode is `shadow`,
/// and nothing for the root system's traffic.
pub fn observe_request(
    cfg: &VmConfig,
    user: Option<&str>,
    agent: Option<&str>,
    system: bool,
    host: &str,
) {
    let Some(checker) = cfg.shadow.as_ref() else {
        return;
    };
    if cfg.gate_mode == GateMode::Shadow && !system {
        checker.observe(user, agent, host);
    }
}
