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

const MAX_CHANNELS: usize = 256;
const CHANNEL_IDLE: Duration = Duration::from_secs(600);

struct Entry {
    channel: Channel,
    used: Instant,
}

#[derive(Default)]
struct Slots {
    entries: HashMap<String, Entry>,
    epoch: u64,
}

pub(super) struct ChannelCache {
    slots: Mutex<Slots>,
    cap: usize,
    idle: Duration,
}

impl Default for ChannelCache {
    fn default() -> Self {
        Self::new(MAX_CHANNELS, CHANNEL_IDLE)
    }
}

fn transport_failure(s: &Status) -> bool {
    std::error::Error::source(s).is_some()
}

async fn push_keys(keys: &KeyState, channel: Channel) -> Result<(), Status> {
    KeyDistributionClient::new(channel)
        .publish_keys(keys.published())
        .await
        .map(|_| ())
}

fn log_refusal(pushed: Result<(), Status>) {
    if let Err(s) = pushed {
        tracing::warn!(code = ?s.code(), message = s.message(), "vm-daemon refused the key set");
    }
}

pub(super) async fn publish_keys(keys: &KeyState, channel: Channel) {
    log_refusal(push_keys(keys, channel).await);
}

impl ChannelCache {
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

    pub(super) fn epoch(&self) -> u64 {
        self.slots().epoch
    }

    pub(super) fn forget(&self, vm_id: &str) {
        let mut slots = self.slots();
        slots.entries.remove(vm_id);
        slots.epoch = slots.epoch.wrapping_add(1);
    }

    pub(super) fn evict(&self, vm_id: &str) {
        self.slots().entries.remove(vm_id);
    }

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

    pub(super) fn put(&self, vm_id: &str, epoch: u64, channel: Channel) {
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

    async fn dial(&self, dialer: &dyn DaemonDialer, vm: &VmSpec) -> Result<Channel, DriverError> {
        let epoch = self.slots().epoch;
        let channel = dialer.connect(vm).await?;
        self.put(&vm.id, epoch, channel.clone());
        Ok(channel)
    }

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
