//! Development rules: the Guard's per-connection `CheckDevEgress` and per-push
//! `CheckPush`, behind [`DevGate`].
//!
//! Only built when `NATIVE_DEVELOPMENT` is on. A Guard error or timeout is
//! `dev_gate_unavailable`, never "no rule": the rules cannot fail open. Nothing
//! here logs a path, header or body.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use guard_proto::guard::v1::{CheckDevEgressRequest, CheckPushRequest, DevEgressMode, RefUpdate};
use service_kit::host::normalize_host;
use tokio::time::{timeout, Instant};
use tonic::Status;

use super::gate::Who;
use super::shadow::{GuardCheck, CACHE_TTL, CHECK_TIMEOUT, MAX_CACHE_ENTRIES};
use crate::decision::{
    ReasonCode, DEV_GATE_UNAVAILABLE, NO_AGENT_IDENTITY, PUSH_BASE_BRANCH, PUSH_NOT_GATE_COMMIT,
    PUSH_NO_PLAN, PUSH_REF_DELETE, PUSH_REF_NOT_ALLOWED, PUSH_UNREADABLE,
};

/// The development rule that applies to one connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevMode {
    /// No development rule.
    None,
    /// An API host of a code host: reads only.
    ApiReadOnly,
    /// A git host: every push is judged by [`DevGate::check_push`].
    GitPushRule,
    /// An IP literal for a gated agent: refuse the connection.
    Refuse,
}

/// The Guard's development questions, as the proxy asks them.
#[tonic::async_trait]
pub trait DevGate: Send + Sync + std::fmt::Debug {
    /// The rule for `who` connecting to `host`.
    ///
    /// # Errors
    /// `dev_gate_unavailable` when the Guard gives no usable answer.
    async fn mode(&self, who: &Who<'_>, host: &str) -> Result<DevMode, ReasonCode>;

    /// Judges one push of `updates` to `path` on `host`; never cached.
    ///
    /// # Errors
    /// The refusal's reason code, `dev_gate_unavailable`, or `no_agent_identity`
    /// for a caller without a user and agent or a system caller.
    async fn check_push(
        &self,
        who: &Who<'_>,
        host: &str,
        path: &str,
        updates: &[RefUpdate],
    ) -> Result<(), ReasonCode>;
}

/// The Guard's two development calls, abstracted so tests need no network.
#[tonic::async_trait]
pub trait DevBackend: Send + Sync {
    /// `CheckDevEgress` for `agent` of `user` on `host`.
    async fn dev_egress(
        &self,
        user: &str,
        agent: &str,
        host: &str,
    ) -> Result<DevEgressMode, Status>;
    /// `CheckPush`: `(allowed, reason)`.
    async fn push(
        &self,
        user: &str,
        agent: &str,
        host: &str,
        path: &str,
        updates: &[RefUpdate],
    ) -> Result<(bool, String), Status>;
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
}

/// Cache key: agent and normalised host.
type Key = (String, String);

/// [`DevGate`] over the Guard: mode answers kept 30 s, errors and pushes never.
pub struct GuardDevGate {
    backend: Arc<dyn DevBackend>,
    cache: Mutex<HashMap<Key, (DevMode, Instant)>>,
}

impl std::fmt::Debug for GuardDevGate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("GuardDevGate")
    }
}

impl GuardDevGate {
    /// A gate that asks `backend`.
    #[must_use]
    pub fn new(backend: Arc<dyn DevBackend>) -> Self {
        Self {
            backend,
            cache: Mutex::new(HashMap::new()),
        }
    }

    fn cached(&self, key: &Key) -> Option<DevMode> {
        let cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        let (mode, at) = cache.get(key)?;
        (at.elapsed() < CACHE_TTL).then_some(*mode)
    }

    /// Keeps `mode`; a cache still full after dropping expired entries skips the insert.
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

/// The caller's user and agent ids; `None` for a caller missing either or a system caller.
fn ids<'a>(who: &Who<'a>) -> Option<(&'a str, &'a str)> {
    if who.system {
        return None;
    }
    Some((who.user?, who.agent?))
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

/// The code for a push refusal reason; an unknown one is unreadable.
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
        let Some((user, agent)) = ids(who) else {
            return Ok(DevMode::None);
        };
        let host = normalize_host(host);
        let key = (agent.to_owned(), host);
        if let Some(mode) = self.cached(&key) {
            return Ok(mode);
        }
        let ask = self.backend.dev_egress(user, agent, &key.1);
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
}
