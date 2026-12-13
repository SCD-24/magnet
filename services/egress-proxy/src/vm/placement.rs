//! Agent placement: whether the agent a VM connection names is placed on that VM.
//!
//! The VM id and the owner come from the host relay's preamble, inside mTLS; the agent comes from
//! the guest (`MAGNET-AGENT <ulid>`, written by the VM daemon from the guest's own `/etc/passwd`),
//! so an agent with root in the guest can name any agent of its user, one of an isolated VM
//! included, and be given that agent's attached secrets and egress approvals. The Guard knows where
//! each agent's computer is (`CheckAgentPlacement`); a claim it answers is not placed is dropped, and
//! the connection is served as one with no agent: no attached route, and the enforcing gate and the
//! development rules refuse it with `no_agent_identity`.
//!
//! Fail closed: a Guard error, a timeout and a full check queue mean the Guard could not answer
//! ([`PlacementGate::check`] is an error). The claim is dropped then too, but the connection is not
//! served as one that never named an agent: where the gate or the development rules would ask the
//! Guard about its agent, it is refused as a Guard outage refuses (`gate_unavailable`,
//! `dev_gate_unavailable`). Only definite answers are kept, for [`CACHE_TTL`]; an error is never
//! cached.
//!
//! One check per user, agent and VM at a time: connections that miss the cache while a check for
//! their key is in flight wait for that check's answer (or its failure) instead of asking again, so
//! a burst of sockets of one agent takes one of the VM's slots, not one each. The check runs as its
//! own task, so it finishes, is cached and leaves the in-flight map even when the connection that
//! started it goes away.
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
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};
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
    /// Root can act as a sibling on the shared VM (an agent placed there has root, or root ran
    /// there since its disk was replaced). For the log only: it never changes `attached_secrets`.
    /// Meaningful only when `placed`. A Guard that does not send the field says false.
    pub shared_root: bool,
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
            shared_root: resp.shared_root,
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

/// What a check gives: the Guard's answer, or why it could not answer.
type Outcome = Result<Placement, &'static str>;

/// A check in flight: holds `None` until the check ends. Closed without a value when the check's
/// task ended without one (it panicked, or the runtime shut down).
type Flight = watch::Receiver<Option<Outcome>>;

/// Confirms, per connection, that the agent a VM names is placed on it.
pub struct PlacementGate {
    inner: Arc<Inner>,
}

/// The gate's state, shared with the checks it runs as tasks.
struct Inner {
    backend: Arc<dyn PlacementBackend>,
    cache: Mutex<HashMap<Key, (Placement, Instant)>>,
    permits: Arc<Semaphore>,
    /// Checks in flight per VM id; an entry exists only while its count is above zero. Counts
    /// distinct keys: connections waiting on a check already in flight take no slot.
    per_vm: Mutex<HashMap<String, usize>>,
    /// The check in flight per key; an entry exists only while its check runs.
    in_flight: Mutex<HashMap<Key, Flight>>,
}

/// One slot of a VM's share, given back on drop.
struct VmSlot {
    inner: Arc<Inner>,
    vm: String,
}

impl Drop for VmSlot {
    fn drop(&mut self) {
        let mut per_vm = self
            .inner
            .per_vm
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(n) = per_vm.get_mut(&self.vm) {
            *n -= 1;
            if *n == 0 {
                per_vm.remove(&self.vm);
            }
        }
    }
}

/// A check's entry in the in-flight map, removed on drop: when the check ends, panics or its task
/// is dropped. Only this check inserted the entry, and none other is inserted for its key while it
/// is there, so the entry removed is this check's.
struct InFlight {
    inner: Arc<Inner>,
    key: Key,
}

impl Drop for InFlight {
    fn drop(&mut self) {
        self.inner
            .in_flight
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&self.key);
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
            inner: Arc::new(Inner {
                backend,
                cache: Mutex::new(HashMap::new()),
                permits: Arc::new(Semaphore::new(MAX_CONCURRENT_CHECKS)),
                per_vm: Mutex::new(HashMap::new()),
                in_flight: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// How many checks are in flight, for tests.
    #[cfg(test)]
    pub(crate) fn in_flight(&self) -> usize {
        self.inner
            .in_flight
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .len()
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
    /// [`CACHE_TTL`]; an error is never kept. While a check for the same user, agent and VM is in
    /// flight this waits for it and gives its result, error included, without asking again.
    pub async fn check(&self, user: &str, agent: &str, vm: &str) -> Outcome {
        let key = (user.to_owned(), agent.to_owned(), vm.to_owned());
        let mut flight = match self.inner.join_or_start(key) {
            Ok(answer) => return Ok(answer),
            Err(Ok(flight)) => flight,
            Err(Err(reason)) => return Err(reason),
        };
        // The check's task ends within `CHECK_TIMEOUT` of its start, so this wait is bounded too.
        let outcome = match flight.wait_for(Option::is_some).await {
            Ok(outcome) => *outcome,
            Err(_) => None,
        };
        outcome.unwrap_or(Err(REASON_ABORTED))
    }
}

impl Inner {
    /// The cached answer (`Ok`); else the check in flight for `key`, joined or newly started
    /// (`Err(Ok)`); else why none could start (`Err(Err)`): the VM's share or the pool is in use.
    /// Holds the in-flight lock throughout, so two callers never both start a check for one key,
    /// and a check that ends is seen either in the cache or as no entry, never as neither then both.
    fn join_or_start(
        self: &Arc<Self>,
        key: Key,
    ) -> Result<Placement, Result<Flight, &'static str>> {
        let mut in_flight = self
            .in_flight
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(answer) = self.cached(&key) {
            return Ok(answer);
        }
        if let Some(flight) = in_flight.get(&key) {
            return Err(Ok(flight.clone()));
        }
        let Some(slot) = self.take_vm_slot(&key.2) else {
            return Err(Err(warn_failed(&key, REASON_VM_CAP)));
        };
        let Ok(permit) = self.permits.clone().try_acquire_owned() else {
            return Err(Err(warn_failed(&key, REASON_CAP)));
        };
        let (tx, rx) = watch::channel(None);
        in_flight.insert(key.clone(), rx.clone());
        let entry = InFlight {
            inner: self.clone(),
            key,
        };
        // Unlocked first: on a closing runtime `spawn` drops the task (and `entry`, which locks
        // the map) on this thread.
        drop(in_flight);
        tokio::spawn(self.clone().run(entry, slot, permit, tx));
        Err(Ok(rx))
    }

    /// One check, run as its own task so it ends even when every connection waiting on it went
    /// away. Leaves the in-flight map (the answer already cached) before giving its outcome.
    async fn run(
        self: Arc<Self>,
        entry: InFlight,
        slot: VmSlot,
        permit: OwnedSemaphorePermit,
        tx: watch::Sender<Option<Outcome>>,
    ) {
        let outcome = self.ask(&entry.key).await;
        // The slot is freed while the entry is still listed, so no caller is refused for a
        // share this check is giving back.
        drop((slot, permit));
        drop(entry);
        tx.send_replace(Some(outcome));
    }

    /// A slot of `vm`'s share of the checks, or `None` when the VM already has its share running.
    fn take_vm_slot(self: &Arc<Self>, vm: &str) -> Option<VmSlot> {
        let mut per_vm = self.per_vm.lock().unwrap_or_else(PoisonError::into_inner);
        let n = per_vm.entry(vm.to_owned()).or_insert(0);
        if *n >= MAX_CHECKS_PER_VM {
            return None;
        }
        *n += 1;
        Some(VmSlot {
            inner: self.clone(),
            vm: vm.to_owned(),
        })
    }

    /// Puts the question to the Guard and keeps a definite answer.
    async fn ask(&self, key: &Key) -> Outcome {
        let ask = self.backend.placement(&key.0, &key.1, &key.2);
        match timeout(CHECK_TIMEOUT, ask).await {
            Err(_) => Err(warn_failed(key, REASON_TIMEOUT)),
            Ok(Err(status)) => Err(warn_failed(key, code_reason(status.code()))),
            Ok(Ok(answer)) => {
                // Not placed never carries secrets, whatever the field says.
                let answer = Placement {
                    attached_secrets: answer.placed && answer.attached_secrets,
                    shared_root: answer.placed && answer.shared_root,
                    ..answer
                };
                if !answer.placed {
                    tracing::warn!(
                        vm_id = %key.2,
                        agent_id = %key.1,
                        "egress.agent_unplaced"
                    );
                }
                self.store(key.clone(), answer);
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
/// The check a connection waited on ended without a result (its task panicked or was dropped).
const REASON_ABORTED: &str = "check_aborted";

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
