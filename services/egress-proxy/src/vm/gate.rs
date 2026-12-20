use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use guard_proto::guard::v1::{
    CheckEgressRequest, EgressAllowReason, EgressApprovalResult, EgressDecision,
    RaiseEgressApprovalRequest,
};
use tokio::sync::Semaphore;
use tokio::time::{sleep, timeout, Instant};
use tonic::Status;

use super::policy::HTTPS_PORT;
use super::ports::{check_gated, guard_port};
use super::shadow::{
    code_reason, GuardCheck, CACHE_TTL, CHECK_TIMEOUT, MAX_CACHE_ENTRIES, MAX_CONCURRENT_CHECKS,
    REASON_CAP, REASON_TIMEOUT, REASON_UNSPECIFIED,
};
use super::{GateMode, VmConfig, VM_SYSTEM_ALLOWLIST_ENV};
use crate::addr::{is_blocked_ip, is_local_name, literal_ip};
use crate::decision::{
    emit_enforce, ReasonCode, APPROVAL_DENIED, APPROVAL_REQUIRED, DESTINATION_NOT_ALLOWED,
    DESTINATION_PRIVATE, GATE_UNAVAILABLE, NO_ACTIVE_RUN, NO_AGENT_IDENTITY,
    UNATTENDED_DESTINATION_NOT_ALLOWED,
};

pub const RECHECK_EVERY: Duration = Duration::from_secs(30);
pub const MAX_FAILED_RECHECKS: u32 = 2;
pub const CAUSE_GRANT_ENDED: &str = "grant_ended";
pub const CAUSE_GATE_UNAVAILABLE: &str = "gate_unavailable";

const REASON_USER_CONTROL: &str = "user_control";
const REASON_NOT_ENFORCING: &str = "not_enforcing";

pub type GuardAnswer = (EgressDecision, EgressAllowReason);

#[tonic::async_trait]
pub trait GateBackend: Send + Sync {
    async fn check(
        &self,
        user: &str,
        agent: &str,
        host: &str,
        port: u16,
    ) -> Result<GuardAnswer, Status>;
    async fn raise(
        &self,
        user: &str,
        agent: &str,
        host: &str,
        port: u16,
    ) -> Result<EgressApprovalResult, Status>;
}

#[tonic::async_trait]
impl GateBackend for GuardCheck {
    async fn check(
        &self,
        user: &str,
        agent: &str,
        host: &str,
        port: u16,
    ) -> Result<GuardAnswer, Status> {
        let req = CheckEgressRequest {
            user_id: user.to_owned(),
            agent_id: agent.to_owned(),
            host: host.to_owned(),
            port: u32::from(port),
        };
        let resp = self.client.clone().check_egress(req).await?.into_inner();
        Ok((
            EgressDecision::try_from(resp.decision).unwrap_or(EgressDecision::Unspecified),
            EgressAllowReason::try_from(resp.reason).unwrap_or(EgressAllowReason::Unspecified),
        ))
    }

    async fn raise(
        &self,
        user: &str,
        agent: &str,
        host: &str,
        port: u16,
    ) -> Result<EgressApprovalResult, Status> {
        let req = RaiseEgressApprovalRequest {
            user_id: user.to_owned(),
            agent_id: agent.to_owned(),
            host: host.to_owned(),
            port: u32::from(port),
        };
        let mut client = self.client.clone();
        let result = client.raise_egress_approval(req).await?.into_inner().result;
        Ok(EgressApprovalResult::try_from(result).unwrap_or(EgressApprovalResult::Unspecified))
    }
}

#[derive(Clone, Copy)]
pub struct Who<'a> {
    pub user: Option<&'a str>,
    pub agent: Option<&'a str>,
    pub system: bool,
    pub attached_secrets: bool,
    pub shared_root: bool,
    pub placement_failure: Option<&'static str>,
}

impl Who<'_> {
    #[must_use]
    pub fn route_agent(&self) -> Option<&str> {
        self.agent.filter(|_| self.attached_secrets)
    }
}

type Key = (String, String, String, u16);

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Recheck {
    Keep,
    Ended,
    Failed,
}

pub struct EnforceGate {
    backend: Arc<dyn GateBackend>,
    allowed: Mutex<HashMap<Key, Instant>>,
    permits: Semaphore,
    recheck_permits: Semaphore,
    live: AtomicUsize,
}

impl std::fmt::Debug for EnforceGate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("EnforceGate")
    }
}

fn failed<T>(key: &Key, reason: &str) -> Result<T, ReasonCode> {
    emit_enforce(GATE_UNAVAILABLE.0, reason, &key.1, &key.2);
    Err(GATE_UNAVAILABLE)
}

impl EnforceGate {
    #[must_use]
    pub fn new(backend: Arc<dyn GateBackend>) -> Self {
        Self {
            backend,
            allowed: Mutex::new(HashMap::new()),
            permits: Semaphore::new(MAX_CONCURRENT_CHECKS),
            recheck_permits: Semaphore::new(MAX_CONCURRENT_CHECKS),
            live: AtomicUsize::new(0),
        }
    }

    #[cfg(test)]
    #[must_use]
    pub fn live_tunnels(&self) -> usize {
        self.live.load(Ordering::SeqCst)
    }

    pub async fn admit(
        self: &Arc<Self>,
        user: &str,
        agent: &str,
        host: &str,
    ) -> Result<Watch, ReasonCode> {
        self.admit_at(user, agent, host, HTTPS_PORT).await
    }

    pub async fn admit_at(
        self: &Arc<Self>,
        user: &str,
        agent: &str,
        host: &str,
        port: u16,
    ) -> Result<Watch, ReasonCode> {
        let key = (
            user.to_owned(),
            agent.to_owned(),
            host.to_owned(),
            guard_port(port),
        );
        if !self.cached(&key) {
            let Ok(_permit) = self.permits.try_acquire() else {
                return failed(&key, REASON_CAP);
            };
            self.ask(&key).await?;
        }
        self.live.fetch_add(1, Ordering::SeqCst);
        Ok(Watch {
            gate: self.clone(),
            key,
        })
    }

    async fn ask(&self, key: &Key) -> Result<(), ReasonCode> {
        let check = self.backend.check(&key.0, &key.1, &key.2, key.3);
        match timeout(CHECK_TIMEOUT, check).await {
            Err(_) => failed(key, REASON_TIMEOUT),
            Ok(Err(status)) => failed(key, code_reason(status.code())),
            Ok(Ok((EgressDecision::Allow, EgressAllowReason::UserControl))) => {
                emit_enforce("allow", REASON_USER_CONTROL, &key.1, &key.2);
                Ok(())
            }
            Ok(Ok((EgressDecision::Allow, _))) => {
                self.store(key);
                Ok(())
            }
            Ok(Ok((EgressDecision::ApprovalRequired, _))) => self.raise(key).await,
            Ok(Ok((EgressDecision::Unspecified, _))) => failed(key, REASON_UNSPECIFIED),
        }
    }

    async fn raise(&self, key: &Key) -> Result<(), ReasonCode> {
        let raise = self.backend.raise(&key.0, &key.1, &key.2, key.3);
        match timeout(CHECK_TIMEOUT, raise).await {
            Err(_) => failed(key, REASON_TIMEOUT),
            Ok(Err(status)) => failed(key, code_reason(status.code())),
            Ok(Ok(EgressApprovalResult::Raised | EgressApprovalResult::AlreadyPending)) => {
                Err(APPROVAL_REQUIRED)
            }
            Ok(Ok(EgressApprovalResult::NoRun)) => Err(NO_ACTIVE_RUN),
            Ok(Ok(EgressApprovalResult::Allowed)) => Ok(()),
            Ok(Ok(EgressApprovalResult::NotEnforcing)) => failed(key, REASON_NOT_ENFORCING),
            Ok(Ok(EgressApprovalResult::Denied)) => Err(APPROVAL_DENIED),
            Ok(Ok(EgressApprovalResult::Unattended)) => Err(UNATTENDED_DESTINATION_NOT_ALLOWED),
            Ok(Ok(EgressApprovalResult::Unspecified)) => failed(key, REASON_UNSPECIFIED),
        }
    }

    async fn recheck_key(&self, key: &Key) -> Recheck {
        let turn = timeout(CHECK_TIMEOUT, self.recheck_permits.acquire()).await;
        let Ok(Ok(_permit)) = turn else {
            return Recheck::Failed;
        };
        let check = self.backend.check(&key.0, &key.1, &key.2, key.3);
        match timeout(CHECK_TIMEOUT, check).await {
            Ok(Ok((EgressDecision::Allow, _))) => Recheck::Keep,
            Ok(Ok((EgressDecision::ApprovalRequired, _))) => Recheck::Ended,
            _ => Recheck::Failed,
        }
    }

    #[cfg(test)]
    pub(super) async fn recheck(&self, user: &str, agent: &str, host: &str) -> Recheck {
        let key = (user.to_owned(), agent.to_owned(), host.to_owned(), 0);
        self.recheck_key(&key).await
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<Key, Instant>> {
        self.allowed.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn cached(&self, key: &Key) -> bool {
        self.lock()
            .get(key)
            .is_some_and(|at| at.elapsed() < CACHE_TTL)
    }

    fn store(&self, key: &Key) {
        let mut cache = self.lock();
        if cache.len() >= MAX_CACHE_ENTRIES {
            cache.retain(|_, at| at.elapsed() < CACHE_TTL);
        }
        if cache.len() < MAX_CACHE_ENTRIES || cache.contains_key(key) {
            cache.insert(key.clone(), Instant::now());
        }
    }
}

pub struct Watch {
    gate: Arc<EnforceGate>,
    key: Key,
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.gate.live.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Watch {
    pub async fn until_cut(self) -> &'static str {
        let mut failures = 0;
        loop {
            sleep(RECHECK_EVERY).await;
            match self.gate.recheck_key(&self.key).await {
                Recheck::Keep => failures = 0,
                Recheck::Ended => return self.cut(CAUSE_GRANT_ENDED),
                Recheck::Failed => failures += 1,
            }
            if failures >= MAX_FAILED_RECHECKS {
                return self.cut(CAUSE_GATE_UNAVAILABLE);
            }
        }
    }

    fn cut(&self, cause: &'static str) -> &'static str {
        let (agent_id, host) = (&self.key.1, &self.key.2);
        tracing::info!(%agent_id, %host, cause, "egress.gate_cut");
        cause
    }
}

pub async fn cut_signal(watch: Option<Watch>) -> &'static str {
    match watch {
        Some(watch) => watch.until_cut().await,
        None => std::future::pending().await,
    }
}

pub async fn until_cut(watch: Option<Watch>, served: impl Future<Output = ()>) {
    tokio::select! {
        () = served => {}
        _ = cut_signal(watch) => {}
    }
}

pub async fn enforce(
    cfg: &VmConfig,
    who: Who<'_>,
    host: &str,
) -> Result<Option<Watch>, ReasonCode> {
    enforce_at(cfg, who, host, HTTPS_PORT).await
}

pub async fn enforce_at(
    cfg: &VmConfig,
    who: Who<'_>,
    host: &str,
    port: u16,
) -> Result<Option<Watch>, ReasonCode> {
    enforce_at_listed(cfg, who, host, port, false).await
}

pub async fn enforce_at_listed(
    cfg: &VmConfig,
    who: Who<'_>,
    host: &str,
    port: u16,
    private_listed: bool,
) -> Result<Option<Watch>, ReasonCode> {
    check_gated(cfg.gate_mode, who.system, port)?;
    if cfg.gate_mode != GateMode::Enforce {
        return Ok(None);
    }
    let private = literal_ip(host).is_some_and(is_blocked_ip) || is_local_name(host);
    if private && !private_listed {
        return Err(DESTINATION_PRIVATE);
    }
    if who.system {
        let listed = cfg.system_allowlist.matches(host);
        return listed.then_some(None).ok_or(DESTINATION_NOT_ALLOWED);
    }
    if let Some(reason) = who.placement_failure {
        emit_enforce(GATE_UNAVAILABLE.0, reason, "", host);
        return Err(GATE_UNAVAILABLE);
    }
    let (Some(user), Some(agent)) = (who.user, who.agent) else {
        return Err(NO_AGENT_IDENTITY);
    };
    let gate = cfg.gate.as_ref().ok_or(GATE_UNAVAILABLE)?;
    gate.admit_at(user, agent, host, port).await.map(Some)
}

pub fn warn_if_no_system_hosts(cfg: &VmConfig) {
    if cfg.gate_mode == GateMode::Enforce && cfg.system_allowlist.is_empty() {
        tracing::warn!(
            env = VM_SYSTEM_ALLOWLIST_ENV,
            "egress.vm_system_allowlist_empty"
        );
    }
}
