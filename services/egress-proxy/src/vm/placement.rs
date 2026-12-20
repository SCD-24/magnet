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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Placement {
    pub placed: bool,
    pub attached_secrets: bool,
    pub shared_root: bool,
}

#[tonic::async_trait]
pub trait PlacementBackend: Send + Sync {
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

pub const MAX_CHECKS_PER_VM: usize = 8;

pub const ATTACHED_TTL: Duration = Duration::from_secs(5);

fn ttl(answer: Placement) -> Duration {
    if answer.placed && answer.attached_secrets {
        ATTACHED_TTL.min(CACHE_TTL)
    } else {
        CACHE_TTL
    }
}

type Key = (String, String, String);

type Outcome = Result<Placement, &'static str>;

type Flight = watch::Receiver<Option<Outcome>>;

pub struct PlacementGate {
    inner: Arc<Inner>,
}

struct Inner {
    backend: Arc<dyn PlacementBackend>,
    cache: Mutex<HashMap<Key, (Placement, Instant)>>,
    permits: Arc<Semaphore>,
    per_vm: Mutex<HashMap<String, usize>>,
    in_flight: Mutex<HashMap<Key, Flight>>,
}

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

    #[cfg(test)]
    pub(crate) fn in_flight(&self) -> usize {
        self.inner
            .in_flight
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .len()
    }

    pub async fn is_placed(&self, user: &str, agent: &str, vm: &str) -> bool {
        self.placement(user, agent, vm).await.placed
    }

    pub async fn placement(&self, user: &str, agent: &str, vm: &str) -> Placement {
        self.check(user, agent, vm).await.unwrap_or_default()
    }

    pub async fn check(&self, user: &str, agent: &str, vm: &str) -> Outcome {
        let key = (user.to_owned(), agent.to_owned(), vm.to_owned());
        let mut flight = match self.inner.join_or_start(key) {
            Ok(answer) => return Ok(answer),
            Err(Ok(flight)) => flight,
            Err(Err(reason)) => return Err(reason),
        };
        let outcome = match flight.wait_for(Option::is_some).await {
            Ok(outcome) => *outcome,
            Err(_) => None,
        };
        outcome.unwrap_or(Err(REASON_ABORTED))
    }
}

impl Inner {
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
        drop(in_flight);
        tokio::spawn(self.clone().run(entry, slot, permit, tx));
        Err(Ok(rx))
    }

    async fn run(
        self: Arc<Self>,
        entry: InFlight,
        slot: VmSlot,
        permit: OwnedSemaphorePermit,
        tx: watch::Sender<Option<Outcome>>,
    ) {
        let outcome = self.ask(&entry.key).await;
        drop((slot, permit));
        drop(entry);
        tx.send_replace(Some(outcome));
    }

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

    async fn ask(&self, key: &Key) -> Outcome {
        let ask = self.backend.placement(&key.0, &key.1, &key.2);
        match timeout(CHECK_TIMEOUT, ask).await {
            Err(_) => Err(warn_failed(key, REASON_TIMEOUT)),
            Ok(Err(status)) => Err(warn_failed(key, code_reason(status.code()))),
            Ok(Ok(answer)) => {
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
const REASON_ABORTED: &str = "check_aborted";

fn warn_failed(key: &Key, reason: &'static str) -> &'static str {
    tracing::warn!(
        vm_id = %key.2,
        agent_id = %key.1,
        reason,
        "egress.agent_placement_unavailable"
    );
    reason
}
