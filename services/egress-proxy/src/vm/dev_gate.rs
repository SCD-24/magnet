use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use guard_proto::guard::v1::{
    CheckDevEgressRequest, CheckPushRequest, CheckRegistryHostRequest, CheckSystemDevEgressRequest,
    DevEgressMode, RefUpdate,
};
use service_kit::host::normalize_host;
use tokio::time::{timeout, Instant};
use tonic::Status;

use super::gate::Who;
use super::registry_hosts::{RegistryAllows, RegistryAsks};
use super::shadow::{GuardCheck, CACHE_TTL, CHECK_TIMEOUT, MAX_CACHE_ENTRIES};
use crate::decision::{
    ReasonCode, DEV_GATE_UNAVAILABLE, NO_AGENT_IDENTITY, PUSH_BASE_BRANCH, PUSH_NOT_GATE_COMMIT,
    PUSH_NO_PLAN, PUSH_REF_DELETE, PUSH_REF_NOT_ALLOWED, PUSH_UNREADABLE,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevMode {
    None,
    ApiReadOnly,
    GitPushRule,
    Refuse,
}

#[tonic::async_trait]
pub trait DevGate: Send + Sync + std::fmt::Debug {
    async fn mode(&self, who: &Who<'_>, host: &str) -> Result<DevMode, ReasonCode>;

    async fn check_push(
        &self,
        who: &Who<'_>,
        host: &str,
        path: &str,
        updates: &[RefUpdate],
    ) -> Result<(), ReasonCode>;

    async fn check_registry_host(&self, vm_id: &str, who: &Who<'_>, host: &str) -> bool;
}

#[tonic::async_trait]
pub trait DevBackend: Send + Sync {
    async fn dev_egress(
        &self,
        user: &str,
        agent: &str,
        host: &str,
    ) -> Result<DevEgressMode, Status>;
    async fn system_dev_egress(&self, user: &str, host: &str) -> Result<DevEgressMode, Status>;
    async fn push(
        &self,
        user: &str,
        agent: &str,
        host: &str,
        path: &str,
        updates: &[RefUpdate],
    ) -> Result<(bool, String), Status>;
    async fn check_registry_host(
        &self,
        user: &str,
        agent: &str,
        host: &str,
    ) -> Result<bool, Status>;
}

#[tonic::async_trait]
impl DevBackend for GuardCheck {
    async fn dev_egress(
        &self,
        user: &str,
        agent: &str,
        host: &str,
    ) -> Result<DevEgressMode, Status> {
        let req = CheckDevEgressRequest {
            user_id: user.to_owned(),
            agent_id: agent.to_owned(),
            host: host.to_owned(),
        };
        let resp = self
            .client
            .clone()
            .check_dev_egress(req)
            .await?
            .into_inner();
        Ok(DevEgressMode::try_from(resp.mode).unwrap_or(DevEgressMode::Unspecified))
    }

    async fn system_dev_egress(&self, user: &str, host: &str) -> Result<DevEgressMode, Status> {
        let req = CheckSystemDevEgressRequest {
            user_id: user.to_owned(),
            host: host.to_owned(),
        };
        let resp = self.client.clone().check_system_dev_egress(req).await?;
        let mode = resp.into_inner().mode;
        Ok(DevEgressMode::try_from(mode).unwrap_or(DevEgressMode::Unspecified))
    }

    async fn push(
        &self,
        user: &str,
        agent: &str,
        host: &str,
        path: &str,
        updates: &[RefUpdate],
    ) -> Result<(bool, String), Status> {
        let req = CheckPushRequest {
            user_id: user.to_owned(),
            agent_id: agent.to_owned(),
            host: host.to_owned(),
            path: path.to_owned(),
            updates: updates.to_vec(),
        };
        let resp = self.client.clone().check_push(req).await?.into_inner();
        Ok((resp.allowed, resp.reason))
    }

    async fn check_registry_host(
        &self,
        user: &str,
        agent: &str,
        host: &str,
    ) -> Result<bool, Status> {
        let req = CheckRegistryHostRequest {
            user_id: user.to_owned(),
            agent_id: agent.to_owned(),
            host: host.to_owned(),
        };
        let resp = self.client.clone().check_registry_host(req).await?;
        Ok(resp.into_inner().allowed)
    }
}

type Key = (Option<String>, Option<String>, String);

pub struct GuardDevGate {
    backend: Arc<dyn DevBackend>,
    cache: Mutex<HashMap<Key, (DevMode, Instant)>>,
    registry: RegistryAllows,
    asks: RegistryAsks,
}

impl std::fmt::Debug for GuardDevGate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("GuardDevGate")
    }
}

impl GuardDevGate {
    #[must_use]
    pub fn new(backend: Arc<dyn DevBackend>) -> Self {
        Self {
            backend,
            cache: Mutex::new(HashMap::new()),
            registry: RegistryAllows::default(),
            asks: RegistryAsks::default(),
        }
    }

    fn cached(&self, key: &Key) -> Option<DevMode> {
        let cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        let (mode, at) = cache.get(key)?;
        (at.elapsed() < CACHE_TTL).then_some(*mode)
    }

    fn store(&self, key: Key, mode: DevMode) {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.len() >= MAX_CACHE_ENTRIES {
            cache.retain(|_, (_, at)| at.elapsed() < CACHE_TTL);
        }
        if cache.len() < MAX_CACHE_ENTRIES || cache.contains_key(&key) {
            cache.insert(key, (mode, Instant::now()));
        }
    }
}

fn ids<'a>(who: &Who<'a>) -> Option<(&'a str, &'a str)> {
    if who.system {
        return None;
    }
    Some((who.user?, who.agent?))
}

fn asker<'a>(who: &Who<'a>) -> Option<(Option<&'a str>, Option<&'a str>)> {
    if who.system {
        return Some((who.user, None));
    }
    ids(who).map(|(user, agent)| (Some(user), Some(agent)))
}

fn mode_of(mode: DevEgressMode) -> Result<DevMode, ReasonCode> {
    match mode {
        DevEgressMode::None => Ok(DevMode::None),
        DevEgressMode::ApiReadOnly => Ok(DevMode::ApiReadOnly),
        DevEgressMode::GitPushRule => Ok(DevMode::GitPushRule),
        DevEgressMode::Refuse => Ok(DevMode::Refuse),
        DevEgressMode::Unspecified => Err(DEV_GATE_UNAVAILABLE),
    }
}

fn push_reason(reason: &str) -> ReasonCode {
    match reason {
        "push_no_plan" => PUSH_NO_PLAN,
        "push_ref_not_allowed" => PUSH_REF_NOT_ALLOWED,
        "push_base_branch" => PUSH_BASE_BRANCH,
        "push_ref_delete" => PUSH_REF_DELETE,
        "push_not_gate_commit" => PUSH_NOT_GATE_COMMIT,
        _ => PUSH_UNREADABLE,
    }
}

#[tonic::async_trait]
impl DevGate for GuardDevGate {
    async fn mode(&self, who: &Who<'_>, host: &str) -> Result<DevMode, ReasonCode> {
        let Some((user, agent)) = asker(who) else {
            return Ok(DevMode::None);
        };
        let key = (
            user.map(str::to_owned),
            agent.map(str::to_owned),
            normalize_host(host),
        );
        if let Some(mode) = self.cached(&key) {
            return Ok(mode);
        }
        let ask = match (user, agent) {
            (Some(user), Some(agent)) => self.backend.dev_egress(user, agent, &key.2),
            _ => self.backend.system_dev_egress(user.unwrap_or(""), &key.2),
        };
        let answer = timeout(CHECK_TIMEOUT, ask).await;
        let mode = mode_of(
            answer
                .map_err(|_| DEV_GATE_UNAVAILABLE)?
                .map_err(|_| DEV_GATE_UNAVAILABLE)?,
        )?;
        self.store(key, mode);
        Ok(mode)
    }

    async fn check_push(
        &self,
        who: &Who<'_>,
        host: &str,
        path: &str,
        updates: &[RefUpdate],
    ) -> Result<(), ReasonCode> {
        let Some((user, agent)) = ids(who) else {
            return Err(NO_AGENT_IDENTITY);
        };
        let host = normalize_host(host);
        let ask = self.backend.push(user, agent, &host, path, updates);
        let answer = timeout(CHECK_TIMEOUT, ask).await;
        let (allowed, reason) = answer
            .map_err(|_| DEV_GATE_UNAVAILABLE)?
            .map_err(|_| DEV_GATE_UNAVAILABLE)?;
        if allowed {
            Ok(())
        } else {
            Err(push_reason(&reason))
        }
    }

    async fn check_registry_host(&self, vm_id: &str, who: &Who<'_>, host: &str) -> bool {
        let Some((user, agent)) = ids(who) else {
            return false;
        };
        let key = (user.to_owned(), agent.to_owned(), normalize_host(host));
        if self.asks.refused(vm_id, &key.2) {
            return false;
        }
        if self.registry.allowed(&key) {
            return true;
        }
        if !self.asks.take(vm_id) {
            return false;
        }
        let ask = self.backend.check_registry_host(user, agent, &key.2);
        match timeout(CHECK_TIMEOUT, ask).await {
            Ok(Ok(true)) => {
                self.registry.store(key);
                true
            }
            Ok(Ok(false)) => {
                self.asks.store_refusal(vm_id, key.2);
                false
            }
            _ => false,
        }
    }
}
