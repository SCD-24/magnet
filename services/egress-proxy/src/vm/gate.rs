//! Enforcing gate: refuses a VM request to a host the Guard does not allow and
//! raises one approval for it, and cuts live tunnels whose grant ended.
//!
//! A connection never waits on a human: every Guard call is bounded by
//! `CHECK_TIMEOUT` and any failure refuses. Only `enforce` mode reaches the
//! Guard from here; `off` and `shadow` pass through untouched and are never cut.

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

/// How often a live tunnel is put to the Guard again.
pub const RECHECK_EVERY: Duration = Duration::from_secs(30);
/// Failed rechecks in a row that cut a tunnel.
pub const MAX_FAILED_RECHECKS: u32 = 2;
/// `egress.tunnel_closed` cause: the Guard asks for approval again.
pub const CAUSE_GRANT_ENDED: &str = "grant_ended";
/// `egress.tunnel_closed` cause: the rechecks kept failing.
pub const CAUSE_GATE_UNAVAILABLE: &str = "gate_unavailable";

const REASON_USER_CONTROL: &str = "user_control";
const REASON_NOT_ENFORCING: &str = "not_enforcing";

/// What `CheckEgress` answered.
pub type GuardAnswer = (EgressDecision, EgressAllowReason);

/// The Guard's two egress calls, abstracted so tests need no network.
#[tonic::async_trait]
pub trait GateBackend: Send + Sync {
    /// Asks whether `agent` of `user` may reach `host` on `port` (0 for 80/443,
    /// see [`guard_port`]) without an approval.
    async fn check(
        &self,
        user: &str,
        agent: &str,
        host: &str,
        port: u16,
    ) -> Result<GuardAnswer, Status>;
    /// Raises the approval card for a refused `host` and `port`.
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

/// Who a VM connection says it is, from its preamble and agent line.
#[derive(Clone, Copy)]
pub struct Who<'a> {
    /// The VM's owner.
    pub user: Option<&'a str>,
    /// Agent ULID; never the `system` marker.
    pub agent: Option<&'a str>,
    /// True for the `system` marker.
    pub system: bool,
    /// Whether routes attached only to `agent` may be used. False where root can act as a sibling
    /// (#900 part 2): `agent` still counts for approvals, but only all-agents routes apply.
    pub attached_secrets: bool,
    /// Whether root can act as a sibling on the shared VM (log field only; see
    /// [`VmHead::shared_root`](super::preamble::VmHead::shared_root)).
    pub shared_root: bool,
    /// Set when an agent was named but the Guard could not answer whether it is placed on the VM:
    /// why, as a Guard failure is logged. `agent` is then `None`. The gate answers
    /// `gate_unavailable` (and logs this reason) and the development rules `dev_gate_unavailable`
    /// where they would ask about the agent, as in a Guard outage, never the no-agent answer.
    pub placement_failure: Option<&'static str>,
}

impl Who<'_> {
    /// The agent whose attached routes may be used, if any.
    #[must_use]
    pub fn route_agent(&self) -> Option<&str> {
        self.agent.filter(|_| self.attached_secrets)
    }
}

/// User, agent, host and [`guard_port`]: keyed as the Guard keys approvals.
type Key = (String, String, String, u16);

/// What a recheck of a live tunnel found.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Recheck {
    Keep,
    Ended,
    Failed,
}

/// Asks the Guard for each new connection and each live tunnel.
pub struct EnforceGate {
    backend: Arc<dyn GateBackend>,
    allowed: Mutex<HashMap<Key, Instant>>,
    permits: Semaphore,
    /// Apart from `permits`: a burst of rechecks must not refuse new connections.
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
    /// A gate asking `backend`.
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

    /// Connections being watched right now.
    #[cfg(test)]
    #[must_use]
    pub fn live_tunnels(&self) -> usize {
        self.live.load(Ordering::SeqCst)
    }

    /// [`EnforceGate::admit_at`] for web traffic.
    pub async fn admit(
        self: &Arc<Self>,
        user: &str,
        agent: &str,
        host: &str,
    ) -> Result<Watch, ReasonCode> {
        self.admit_at(user, agent, host, HTTPS_PORT).await
    }

    /// Admits a connection to `host:port` and returns its [`Watch`].
    ///
    /// # Errors
    /// The refusal's reason. Bounded: this never waits on a human.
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

    /// Asks the Guard fresh, past the cache: reading it would lengthen the time a
    /// tunnel can outlive its grant. Waits its turn rather than failing on a burst.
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

    /// [`EnforceGate::recheck_key`] for web traffic.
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

    /// Keeps a normal allow; a cache still full after dropping expired entries
    /// skips the insert rather than growing.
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

/// One admitted connection under recheck. It is tracked until dropped, which
/// also stops its recheck: the loop runs only inside [`Watch::until_cut`].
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
    /// Rechecks every [`RECHECK_EVERY`] and resolves with the cause once the
    /// connection must be cut.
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

/// Resolves when `watch` says to cut; with no watch, never.
pub async fn cut_signal(watch: Option<Watch>) -> &'static str {
    match watch {
        Some(watch) => watch.until_cut().await,
        None => std::future::pending().await,
    }
}

/// Runs `served` until it ends or `watch` cuts it; a cut drops it, closing its connection.
pub async fn until_cut(watch: Option<Watch>, served: impl Future<Output = ()>) {
    tokio::select! {
        () = served => {}
        _ = cut_signal(watch) => {}
    }
}

/// [`enforce_at`] for web traffic.
pub async fn enforce(
    cfg: &VmConfig,
    who: Who<'_>,
    host: &str,
) -> Result<Option<Watch>, ReasonCode> {
    enforce_at(cfg, who, host, HTTPS_PORT).await
}

/// The gate's answer for one VM request to the normalized `host` on `port`.
/// `off` and `shadow` always pass web ports with no watch and refuse others, as
/// does system traffic; only an agent's connection is watched.
///
/// # Errors
/// The refusal's reason.
pub async fn enforce_at(
    cfg: &VmConfig,
    who: Who<'_>,
    host: &str,
    port: u16,
) -> Result<Option<Watch>, ReasonCode> {
    enforce_at_listed(cfg, who, host, port, false).await
}

/// [`enforce_at`] for a destination that may be in the VM private allowlist
/// (`private_listed`): the private pre-check is skipped, every other rule and
/// the Guard check still apply.
///
/// # Errors
/// The refusal's reason.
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
    // Refused below anyway; asking first would raise a card for a host nobody can reach.
    let private = literal_ip(host).is_some_and(is_blocked_ip) || is_local_name(host);
    if private && !private_listed {
        return Err(DESTINATION_PRIVATE);
    }
    if who.system {
        let listed = cfg.system_allowlist.matches(host);
        return listed.then_some(None).ok_or(DESTINATION_NOT_ALLOWED);
    }
    if let Some(reason) = who.placement_failure {
        // As a Guard outage is logged; the claimed agent was not confirmed, so none is named.
        emit_enforce(GATE_UNAVAILABLE.0, reason, "", host);
        return Err(GATE_UNAVAILABLE);
    }
    let (Some(user), Some(agent)) = (who.user, who.agent) else {
        return Err(NO_AGENT_IDENTITY);
    };
    let gate = cfg.gate.as_ref().ok_or(GATE_UNAVAILABLE)?;
    gate.admit_at(user, agent, host, port).await.map(Some)
}

/// Startup warning: enforcing with no system hosts refuses all package installs.
pub fn warn_if_no_system_hosts(cfg: &VmConfig) {
    if cfg.gate_mode == GateMode::Enforce && cfg.system_allowlist.is_empty() {
        tracing::warn!(
            env = VM_SYSTEM_ALLOWLIST_ENV,
            "egress.vm_system_allowlist_empty"
        );
    }
}
