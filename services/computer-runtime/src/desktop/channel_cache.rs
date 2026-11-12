//! The daemon channels a [`super::GrpcDesktopDriver`] keeps open across calls: one per VM, so
//! consecutive calls to one VM's daemon share one mTLS connection instead of dialing each time.
//!
//! A channel is dialed on a miss, through the driver's dialer and its checks, and cached under
//! its VM id. It never reconnects by itself (`dial::once`): once its connection is lost, every
//! call on it fails in transport. The lifecycle drops a VM's channel ([`ChannelCache::forget`])
//! whenever the VM's guest is replaced or stops running. Each forget starts a new cache epoch: a
//! dial that began in an earlier one serves its own call but is never cached, so a dial racing a
//! replacement cannot outlive it, and a cached channel was always dialed after its VM's last
//! forget. A call that fails in transport evicts its VM's channel. Only calls safe to repeat are
//! retried, once, on a fresh dial, and only when the channel that failed came from the cache.

// `tonic::Status` is the error type of every daemon call.
#![allow(clippy::result_large_err)]

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
use token_verify::keys::KeyState;
use tokio::time::Instant;
use tonic::transport::Channel;
use tonic::Status;

use super::dial::DaemonDialer;
use crate::driver::{DriverError, VmSpec};

/// Most channels kept open at once; caching one more drops the one unused the longest.
const MAX_CHANNELS: usize = 256;
/// How long an unused channel stays cached. A VM that stops running without a forget (a deleted
/// one) drops out this way, or under [`MAX_CHANNELS`].
const CHANNEL_IDLE: Duration = Duration::from_secs(600);

/// One cached channel and when a call last took it.
struct Entry {
    channel: Channel,
    used: Instant,
}

/// The cached channels by VM id, and the epoch: how many forgets there have been.
#[derive(Default)]
struct Slots {
    entries: HashMap<String, Entry>,
    epoch: u64,
}

/// Open daemon channels by VM id; see the module doc.
pub(super) struct ChannelCache {
    slots: Mutex<Slots>,
    cap: usize,
    idle: Duration,
}

impl Default for ChannelCache {
    /// Up to [`MAX_CHANNELS`] channels, each dropped after [`CHANNEL_IDLE`] unused.
    fn default() -> Self {
        Self::new(MAX_CHANNELS, CHANNEL_IDLE)
    }
}

/// Whether `s` is a failure of the connection rather than an answer of the daemon: tonic gives
/// a status it made from a transport error a source, and a status the daemon sent has none.
fn transport_failure(s: &Status) -> bool {
    std::error::Error::source(s).is_some()
}

/// Pushes the runtime's key set (its `signed_key_set` unchanged) to the daemon over `channel`.
async fn push_keys(keys: &KeyState, channel: Channel) -> Result<(), Status> {
    KeyDistributionClient::new(channel)
        .publish_keys(keys.published())
        .await
        .map(|_| ())
}

/// Logs a refused key push; the daemon then checks tokens with the keys it already trusts.
fn log_refusal(pushed: Result<(), Status>) {
    if let Err(s) = pushed {
        tracing::warn!(code = ?s.code(), message = s.message(), "vm-daemon refused the key set");
    }
}

/// Relays the runtime's key set to the daemon over `channel`. A refusal is only logged: the
/// daemon then checks the token with the keys it already trusts.
pub(super) async fn publish_keys(keys: &KeyState, channel: Channel) {
    log_refusal(push_keys(keys, channel).await);
}

impl ChannelCache {
    /// A cache of at most `cap` channels, each dropped after `idle` unused.
    fn new(cap: usize, idle: Duration) -> Self {
        Self {
            slots: Mutex::new(Slots::default()),
            cap,
            idle,
        }
    }

    fn slots(&self) -> MutexGuard<'_, Slots> {
        self.slots.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Drops the channel of VM `vm_id` and starts a new epoch: its guest was replaced or stopped
    /// running, so no later call may reach it on a channel dialed before.
    pub(super) fn forget(&self, vm_id: &str) {
        let mut slots = self.slots();
        slots.entries.remove(vm_id);
        slots.epoch = slots.epoch.wrapping_add(1);
    }

    /// Drops the channel of VM `vm_id` after a call on it failed in transport.
    pub(super) fn evict(&self, vm_id: &str) {
        self.slots().entries.remove(vm_id);
    }

    /// The cached channel of VM `vm_id`, unless it went unused for the idle time.
    fn get(&self, vm_id: &str) -> Option<Channel> {
        let mut slots = self.slots();
        if slots.entries.get(vm_id)?.used.elapsed() >= self.idle {
            slots.entries.remove(vm_id);
            return None;
        }
        let entry = slots.entries.get_mut(vm_id)?;
        entry.used = Instant::now();
        Some(entry.channel.clone())
    }

    /// Caches `channel` for VM `vm_id` unless a forget came since its dial began in `epoch`.
    /// Drops idle channels first, then the one unused the longest while the cache is full.
    fn put(&self, vm_id: &str, epoch: u64, channel: Channel) {
        let mut slots = self.slots();
        if slots.epoch != epoch {
            return;
        }
        let idle = self.idle;
        slots.entries.retain(|_, e| e.used.elapsed() < idle);
        if slots.entries.len() >= self.cap && !slots.entries.contains_key(vm_id) {
            let oldest = slots.entries.iter().min_by_key(|(_, e)| e.used);
            if let Some(id) = oldest.map(|(id, _)| id.clone()) {
                slots.entries.remove(&id);
            }
        }
        let used = Instant::now();
        slots
            .entries
            .insert(vm_id.to_string(), Entry { channel, used });
    }

    /// A new dial to the daemon of `vm`, cached unless a forget came while it dialed.
    async fn dial(&self, dialer: &dyn DaemonDialer, vm: &VmSpec) -> Result<Channel, DriverError> {
        let epoch = self.slots().epoch;
        let channel = dialer.connect(vm).await?;
        self.put(&vm.id, epoch, channel.clone());
        Ok(channel)
    }

    /// The channel to the daemon of `vm`, and whether it came from the cache; a miss dials.
    async fn channel(
        &self,
        dialer: &dyn DaemonDialer,
        vm: &VmSpec,
    ) -> Result<(Channel, bool), DriverError> {
        if let Some(channel) = self.get(&vm.id) {
            return Ok((channel, true));
        }
        Ok((self.dial(dialer, vm).await?, false))
    }

    /// Awaits `call`, evicting the channel of VM `vm_id` when it failed in transport.
    async fn attempt<T>(
        &self,
        vm_id: &str,
        call: impl Future<Output = Result<T, Status>>,
    ) -> Result<T, Status> {
        let res = call.await;
        if matches!(&res, Err(s) if transport_failure(s)) {
            self.evict(vm_id);
        }
        res
    }

    /// Runs `call`, a call safe to repeat, on the channel to the daemon of `vm`. When it fails in
    /// transport on a cached channel, runs it once more on a fresh dial. The outer error is a
    /// dial's; the inner result is the call's.
    pub(super) async fn idempotent<T, F, Fut>(
        &self,
        dialer: &dyn DaemonDialer,
        vm: &VmSpec,
        call: F,
    ) -> Result<Result<T, Status>, DriverError>
    where
        F: Fn(Channel) -> Fut,
        Fut: Future<Output = Result<T, Status>>,
    {
        let (channel, cached) = self.channel(dialer, vm).await?;
        match self.attempt(&vm.id, call(channel)).await {
            Err(s) if cached && transport_failure(&s) => {
                let fresh = self.dial(dialer, vm).await?;
                Ok(self.attempt(&vm.id, call(fresh)).await)
            }
            done => Ok(done),
        }
    }

    /// The channel to the daemon of `vm`, over which `keys` were just pushed. A push that fails
    /// in transport on a cached channel is made once more over a fresh dial, which is returned
    /// (a push is safe to repeat). A refusal is only logged, as by [`publish_keys`].
    pub(super) async fn keyed(
        &self,
        dialer: &dyn DaemonDialer,
        vm: &VmSpec,
        keys: &KeyState,
    ) -> Result<Channel, DriverError> {
        let (channel, cached) = self.channel(dialer, vm).await?;
        match self.attempt(&vm.id, push_keys(keys, channel.clone())).await {
            Err(s) if cached && transport_failure(&s) => {
                let fresh = self.dial(dialer, vm).await?;
                log_refusal(self.attempt(&vm.id, push_keys(keys, fresh.clone())).await);
                Ok(fresh)
            }
            pushed => {
                log_refusal(pushed);
                Ok(channel)
            }
        }
    }
}

#[cfg(test)]
#[path = "channel_cache_tests.rs"]
mod tests;
