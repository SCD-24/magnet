//! Agent placement: whether the agent a VM connection names is placed on that VM.
//!
//! The VM id and the owner come from the host relay's preamble, inside mTLS; the agent comes from
//! the guest (`MAGNET-AGENT <ulid>`, written by the VM daemon from the guest's own `/etc/passwd`),
//! so an agent with root in the guest can name any agent of its user, one of an isolated VM
//! included, and be given that agent's attached secrets and egress approvals. The Guard knows where
//! each agent's computer is (`CheckAgentPlacement`); a claim it does not confirm is dropped, and the
//! connection is served as one with no agent: no attached route, and the enforcing gate refuses it
//! with `no_agent_identity`.
//!
//! Fail closed: a Guard error, a timeout, a full check queue and an unknown answer all drop the
//! claim. Only definite answers are kept, for [`CACHE_TTL`]; an error is never cached.
//!
//! This binds an agent to a VM. It does not tell two agents of the same shared VM apart: root there
//! can still act as a sibling (#804, item D).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use guard_proto::guard::v1::CheckAgentPlacementRequest;
use tokio::sync::Semaphore;
use tokio::time::{timeout, Instant};
use tonic::Status;

use super::shadow::{
    code_reason, GuardCheck, CACHE_TTL, CHECK_TIMEOUT, MAX_CACHE_ENTRIES, MAX_CONCURRENT_CHECKS,
    REASON_CAP, REASON_TIMEOUT,
};

/// The Guard's placement question, abstracted so tests need no network.
#[tonic::async_trait]
pub trait PlacementBackend: Send + Sync {
    /// `CheckAgentPlacement`: whether `agent` of `user` is placed on `vm`.
    async fn placed(&self, user: &str, agent: &str, vm: &str) -> Result<bool, Status>;
}

#[tonic::async_trait]
impl PlacementBackend for GuardCheck {
    async fn placed(&self, user: &str, agent: &str, vm: &str) -> Result<bool, Status> {
        let req = CheckAgentPlacementRequest {
            user_id: user.to_owned(),
            agent_id: agent.to_owned(),
            vm_id: vm.to_owned(),
        };
        let resp = self
            .client
            .clone()
            .check_agent_placement(req)
            .await?
            .into_inner();
        Ok(resp.placed)
    }
}

/// User, agent and VM.
type Key = (String, String, String);

/// Confirms, per connection, that the agent a VM names is placed on it.
pub struct PlacementGate {
    backend: Arc<dyn PlacementBackend>,
    cache: Mutex<HashMap<Key, (bool, Instant)>>,
    permits: Semaphore,
}

impl std::fmt::Debug for PlacementGate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PlacementGate")
    }
}

impl PlacementGate {
    /// A gate asking `backend`.
    #[must_use]
    pub fn new(backend: Arc<dyn PlacementBackend>) -> Self {
        Self {
            backend,
            cache: Mutex::new(HashMap::new()),
            permits: Semaphore::new(MAX_CONCURRENT_CHECKS),
        }
    }

    /// Whether the Guard confirms `agent` of `user` is placed on `vm`. False for a refusal and for
    /// any failure to ask (logged with its reason); a definite answer is reused for [`CACHE_TTL`].
    pub async fn is_placed(&self, user: &str, agent: &str, vm: &str) -> bool {
        let key = (user.to_owned(), agent.to_owned(), vm.to_owned());
        if let Some(placed) = self.cached(&key) {
            return placed;
        }
        let Ok(_permit) = self.permits.try_acquire() else {
            warn_failed(&key, REASON_CAP);
            return false;
        };
        let ask = self.backend.placed(user, agent, vm);
        match timeout(CHECK_TIMEOUT, ask).await {
            Err(_) => {
                warn_failed(&key, REASON_TIMEOUT);
                false
            }
            Ok(Err(status)) => {
                warn_failed(&key, code_reason(status.code()));
                false
            }
            Ok(Ok(placed)) => {
                if !placed {
                    tracing::warn!(
                        vm_id = %key.2,
                        agent_id = %key.1,
                        "egress.agent_unplaced"
                    );
                }
                self.store(key, placed);
                placed
            }
        }
    }

    fn cached(&self, key: &Key) -> Option<bool> {
        let cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        let (placed, at) = cache.get(key)?;
        (at.elapsed() < CACHE_TTL).then_some(*placed)
    }

    /// Keeps `placed`; a cache still full after dropping expired entries skips the insert.
    fn store(&self, key: Key, placed: bool) {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.len() >= MAX_CACHE_ENTRIES {
            cache.retain(|_, (_, at)| at.elapsed() < CACHE_TTL);
        }
        if cache.len() < MAX_CACHE_ENTRIES || cache.contains_key(&key) {
            cache.insert(key, (placed, Instant::now()));
        }
    }
}

fn warn_failed(key: &Key, reason: &str) {
    tracing::warn!(
        vm_id = %key.2,
        agent_id = %key.1,
        reason,
        "egress.agent_placement_unavailable"
    );
}
