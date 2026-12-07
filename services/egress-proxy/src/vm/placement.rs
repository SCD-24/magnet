//! Agent placement: whether the agent a VM connection names is placed on that VM.
//!
//! The VM id and the owner come from the host relay's preamble, inside mTLS; the agent comes from
//! the guest (`MAGNET-AGENT <ulid>`, written by the VM daemon from the guest's own `/etc/passwd`),
//! so an agent with root in the guest can name any agent of its user, one of an isolated VM
//! included, and be given that agent's attached secrets and egress approvals. The Guard knows where
//! each agent's computer is (`CheckAgentPlacement`); a claim it answers is not placed is dropped, and
//! the connection is served as one with no agent: no attached route, and the enforcing gate refuses
//! it with `no_agent_identity`.
//!
//! Fail closed: a Guard error, a timeout and a full check queue mean the Guard could not answer
//! ([`PlacementGate::check`] is an error). The claim is dropped then too, but the connection is not
//! served as one that never named an agent: where the gate or the development rules would ask the
//! Guard about its agent, it is refused as a Guard outage refuses (`gate_unavailable`,
//! `dev_gate_unavailable`). Only definite answers are kept, for [`CACHE_TTL`]; an error is never
//! cached.
//!
//! This binds an agent to a VM. It does not tell two agents of the same shared VM apart: root there
//! can act as a sibling (#804, item D). So the Guard also says whether secrets attached only to an
//! agent may be injected (`attached_secrets`): not on the shared VM while any agent placed there has
//! root. Such a connection keeps its agent for approvals but gets only all-agents secrets.
//!
//! The answer is not taken once per connection: every request of an intercepted connection that
//! opened with attached secrets asks again (`routing::attached_now`), because root can take over a
//! sibling's open socket. An answer that allows them is reused for [`ATTACHED_TTL`] only.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use guard_proto::guard::v1::CheckAgentPlacementRequest;
use tokio::sync::Semaphore;
use tokio::time::{timeout, Instant};
use tonic::Status;

use super::shadow::{
    code_reason, GuardCheck, CACHE_TTL, CHECK_TIMEOUT, MAX_CACHE_ENTRIES, MAX_CONCURRENT_CHECKS,
    REASON_CAP, REASON_TIMEOUT,
};

/// What the Guard says of an agent a connection names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Placement {
    /// The agent is placed on the VM.
    pub placed: bool,
    /// Secrets attached only to the agent may be injected. False on the shared VM while any agent
    /// placed there has root, which can run as a sibling (#900, #804 item D). Meaningful only when
    /// `placed`. A Guard that does not send the field says false.
    pub attached_secrets: bool,
}

/// The Guard's placement question, abstracted so tests need no network.
#[tonic::async_trait]
pub trait PlacementBackend: Send + Sync {
    /// `CheckAgentPlacement`: where `agent` of `user` is, as seen from `vm`.
    async fn placement(&self, user: &str, agent: &str, vm: &str) -> Result<Placement, Status>;
}

#[tonic::async_trait]
impl PlacementBackend for GuardCheck {
    async fn placement(&self, user: &str, agent: &str, vm: &str) -> Result<Placement, Status> {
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
        Ok(Placement {
            placed: resp.placed,
            attached_secrets: resp.attached_secrets,
        })
    }
}

/// Most placement checks one VM may have in flight at once. The shared pool
/// ([`MAX_CONCURRENT_CHECKS`]) is for all VMs; without this share a guest that opens many
/// connections naming random agents could take all of it and make other VMs' first connections
/// lose their agent (#903). A VM past its share gets no answer for its own claims, as a full pool
/// does: its connections are refused where the Guard would be asked, never served as agent-less.
pub const MAX_CHECKS_PER_VM: usize = 8;

/// How long an answer that lets attached secrets through is reused. Shorter than [`CACHE_TTL`]
/// because every request of an open connection asks again (#900 part B): root that turns on or
/// taints the VM takes this long, at most, to reach a connection that already opened. Any other
/// answer (not placed, no attached secrets) is reused for [`CACHE_TTL`]: it only takes rights away.
pub const ATTACHED_TTL: Duration = Duration::from_secs(5);

/// How long `answer` is reused.
fn ttl(answer: Placement) -> Duration {
    if answer.placed && answer.attached_secrets {
        ATTACHED_TTL.min(CACHE_TTL)
    } else {
        CACHE_TTL
    }
}

/// User, agent and VM.
type Key = (String, String, String);

/// Confirms, per connection, that the agent a VM names is placed on it.
pub struct PlacementGate {
    backend: Arc<dyn PlacementBackend>,
    cache: Mutex<HashMap<Key, (Placement, Instant)>>,
    permits: Semaphore,
    /// Checks in flight per VM id; an entry exists only while its count is above zero.
    per_vm: Mutex<HashMap<String, usize>>,
}

/// One slot of a VM's share, given back on drop.
struct VmSlot<'a> {
    gate: &'a PlacementGate,
    vm: &'a str,
}

impl Drop for VmSlot<'_> {
    fn drop(&mut self) {
        let mut per_vm = self
            .gate
            .per_vm
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(n) = per_vm.get_mut(self.vm) {
            *n -= 1;
            if *n == 0 {
                per_vm.remove(self.vm);
            }
        }
    }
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
            per_vm: Mutex::new(HashMap::new()),
        }
    }

    /// A slot of `vm`'s share of the checks, or `None` when the VM already has its share running.
    fn take_vm_slot<'a>(&'a self, vm: &'a str) -> Option<VmSlot<'a>> {
        let mut per_vm = self.per_vm.lock().unwrap_or_else(PoisonError::into_inner);
        let n = per_vm.entry(vm.to_owned()).or_insert(0);
        if *n >= MAX_CHECKS_PER_VM {
            return None;
        }
        *n += 1;
        Some(VmSlot { gate: self, vm })
    }

    /// Whether the Guard confirms `agent` of `user` is placed on `vm`; see [`Self::placement`].
    pub async fn is_placed(&self, user: &str, agent: &str, vm: &str) -> bool {
        self.placement(user, agent, vm).await.placed
    }

    /// What the Guard says of `agent` of `user` on `vm`, not placed (the default) when it could not
    /// answer; see [`Self::check`].
    pub async fn placement(&self, user: &str, agent: &str, vm: &str) -> Placement {
        self.check(user, agent, vm).await.unwrap_or_default()
    }

    /// What the Guard says of `agent` of `user` on `vm`.
    ///
    /// # Errors
    /// Why the Guard could not answer, as the gate logs it: a Guard error's code, a timeout, a full
    /// shared pool or the VM's share in use (each also logged). A definite answer is reused for
    /// [`CACHE_TTL`]; an error is never kept.
    pub async fn check(
        &self,
        user: &str,
        agent: &str,
        vm: &str,
    ) -> Result<Placement, &'static str> {
        let key = (user.to_owned(), agent.to_owned(), vm.to_owned());
        if let Some(answer) = self.cached(&key) {
            return Ok(answer);
        }
        let Some(_slot) = self.take_vm_slot(vm) else {
            return Err(warn_failed(&key, REASON_VM_CAP));
        };
        let Ok(_permit) = self.permits.try_acquire() else {
            return Err(warn_failed(&key, REASON_CAP));
        };
        let ask = self.backend.placement(user, agent, vm);
        match timeout(CHECK_TIMEOUT, ask).await {
            Err(_) => Err(warn_failed(&key, REASON_TIMEOUT)),
            Ok(Err(status)) => Err(warn_failed(&key, code_reason(status.code()))),
            Ok(Ok(answer)) => {
                // Not placed never carries secrets, whatever the field says.
                let answer = Placement {
                    attached_secrets: answer.placed && answer.attached_secrets,
                    ..answer
                };
                if !answer.placed {
                    tracing::warn!(
                        vm_id = %key.2,
                        agent_id = %key.1,
                        "egress.agent_unplaced"
                    );
                }
                self.store(key, answer);
                Ok(answer)
            }
        }
    }

    fn cached(&self, key: &Key) -> Option<Placement> {
        let cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        let (answer, at) = cache.get(key)?;
        (at.elapsed() < ttl(*answer)).then_some(*answer)
    }

    /// Keeps `answer`; a cache still full after dropping expired entries skips the insert.
    fn store(&self, key: Key, answer: Placement) {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.len() >= MAX_CACHE_ENTRIES {
            cache.retain(|_, (answer, at)| at.elapsed() < ttl(*answer));
        }
        if cache.len() < MAX_CACHE_ENTRIES || cache.contains_key(&key) {
            cache.insert(key, (answer, Instant::now()));
        }
    }
}

const REASON_VM_CAP: &str = "vm_check_cap";

/// Logs a check that got no answer and returns its `reason`.
fn warn_failed(key: &Key, reason: &'static str) -> &'static str {
    tracing::warn!(
        vm_id = %key.2,
        agent_id = %key.1,
        reason,
        "egress.agent_placement_unavailable"
    );
    reason
}
