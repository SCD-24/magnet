use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use tonic::Status;

use crate::grpc::vault_status;
use crate::oauth::{bearer_record, NOT_CONFIGURED};
use crate::provider::Provider;
use crate::vault::{CasWrite, CredentialVault, RefreshRecord, RefreshStore, Secret, StoredRefresh};

pub const REFRESH_LEEWAY: Duration = Duration::from_mins(5);
pub const NEEDS_RECONNECT: &str = "needs_reconnect";

pub type WallClock = Arc<dyn Fn() -> SystemTime + Send + Sync>;

#[derive(Debug, Clone)]
pub struct Tracked {
    pub user_id: String,
    pub connection_id: String,
    pub listed_id: String,
    pub refresh_token: Secret,
    pub expires_at: Option<SystemTime>,
    pub version: u64,
}

#[derive(Debug, Clone)]
pub struct Refreshed {
    pub access_token: Secret,
    pub refresh_token: Option<Secret>,
    pub expires_in: Option<Duration>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefreshError {
    Refused,
    Unavailable,
}

#[tonic::async_trait]
pub trait TokenRefresher: Send + Sync {
    async fn refresh(
        &self,
        listed_id: &str,
        refresh_token: &Secret,
    ) -> Result<Refreshed, RefreshError>;
}

#[tonic::async_trait]
pub trait RegistryStatus: Send + Sync {
    async fn set_status(
        &self,
        user_id: &str,
        connection_id: &str,
        status: &str,
    ) -> Result<(), Status>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Saved {
    Stored,
    Discarded,
}

#[tonic::async_trait]
pub trait RefreshSource: Send + Sync {
    async fn list(&self) -> Result<Vec<Tracked>, Status>;
    async fn save(
        &self,
        tracked: &Tracked,
        refreshed: &Refreshed,
        expires_at: Option<SystemTime>,
    ) -> Result<Saved, Status>;
    async fn forget(&self, tracked: &Tracked) -> Result<(), Status>;
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PassReport {
    pub refreshed: u32,
    pub marked_needs_reconnect: u32,
    pub deferred: u32,
    pub discarded: u32,
    pub failed: u32,
}

#[derive(Clone, Copy)]
enum Outcome {
    Refreshed,
    Marked,
    Deferred,
    Discarded,
    Failed,
}

impl PassReport {
    fn count(&mut self, outcome: Outcome) {
        let slot = match outcome {
            Outcome::Refreshed => &mut self.refreshed,
            Outcome::Marked => &mut self.marked_needs_reconnect,
            Outcome::Deferred => &mut self.deferred,
            Outcome::Discarded => &mut self.discarded,
            Outcome::Failed => &mut self.failed,
        };
        *slot += 1;
    }
}

fn is_due(tracked: &Tracked, now: SystemTime) -> bool {
    let horizon = now.checked_add(REFRESH_LEEWAY);
    let due = |at| horizon.is_none_or(|h| h >= at);
    tracked.expires_at.is_some_and(due)
}

pub struct Refresher {
    source: Arc<dyn RefreshSource>,
    tokens: Arc<dyn TokenRefresher>,
    registry: Arc<dyn RegistryStatus>,
    clock: WallClock,
}

impl Refresher {
    #[must_use]
    pub fn new(
        source: Arc<dyn RefreshSource>,
        tokens: Arc<dyn TokenRefresher>,
        registry: Arc<dyn RegistryStatus>,
        clock: WallClock,
    ) -> Self {
        Self {
            source,
            tokens,
            registry,
            clock,
        }
    }

    pub async fn run_pass(&self) -> PassReport {
        let mut report = PassReport::default();
        let tracked = match self.source.list().await {
            Ok(tracked) => tracked,
            Err(status) => {
                tracing::warn!(code = ?status.code(), "refresh state could not be listed");
                return report;
            }
        };
        let now = (self.clock)();
        for t in tracked.iter().filter(|t| is_due(t, now)) {
            report.count(self.refresh_one(t, now).await);
        }
        report
    }

    async fn refresh_one(&self, t: &Tracked, now: SystemTime) -> Outcome {
        match self.tokens.refresh(&t.listed_id, &t.refresh_token).await {
            Ok(refreshed) => self.store(t, &refreshed, now).await,
            Err(RefreshError::Refused) => self.mark_needs_reconnect(t).await,
            Err(RefreshError::Unavailable) => {
                let (user_id, connection_id) = (&t.user_id, &t.connection_id);
                tracing::warn!(%user_id, %connection_id, "token endpoint unavailable; will retry");
                Outcome::Deferred
            }
        }
    }

    async fn store(&self, t: &Tracked, refreshed: &Refreshed, now: SystemTime) -> Outcome {
        let expires_at = refreshed
            .expires_in
            .map(|d| now.checked_add(d).unwrap_or(now));
        let (user_id, connection_id) = (&t.user_id, &t.connection_id);
        match self.source.save(t, refreshed, expires_at).await {
            Ok(Saved::Stored) => {
                tracing::info!(%user_id, %connection_id, "oauth access token refreshed");
                Outcome::Refreshed
            }
            Ok(Saved::Discarded) => {
                tracing::info!(%user_id, %connection_id, "connection changed; refresh dropped");
                Outcome::Discarded
            }
            Err(status) => {
                let code = status.code();
                tracing::error!(%user_id, %connection_id, ?code, "refreshed token was not stored");
                Outcome::Failed
            }
        }
    }

    async fn mark_needs_reconnect(&self, t: &Tracked) -> Outcome {
        let (user_id, connection_id) = (&t.user_id, &t.connection_id);
        let set = self
            .registry
            .set_status(user_id, connection_id, NEEDS_RECONNECT)
            .await;
        if let Err(status) = set {
            tracing::error!(%user_id, %connection_id, code = ?status.code(), "status not set");
            return Outcome::Failed;
        }
        if let Err(status) = self.source.forget(t).await {
            tracing::error!(%user_id, %connection_id, code = ?status.code(), "not forgotten");
            return Outcome::Failed;
        }
        tracing::warn!(%user_id, %connection_id, "refresh refused; needs reconnect");
        Outcome::Marked
    }
}

pub struct VaultSource {
    creds: Arc<dyn CredentialVault>,
    store: Arc<dyn RefreshStore>,
    hosts: HashMap<String, String>,
}

impl VaultSource {
    #[must_use]
    pub fn new(
        creds: Arc<dyn CredentialVault>,
        store: Arc<dyn RefreshStore>,
        providers: &HashMap<String, Provider>,
    ) -> Self {
        let hosts = providers.iter().map(|(id, p)| (id.clone(), p.host.clone()));
        let hosts = hosts.collect();
        Self {
            creds,
            store,
            hosts,
        }
    }

    async fn cas(
        &self,
        t: &Tracked,
        record: &RefreshRecord,
        version: u64,
    ) -> Result<CasWrite, Status> {
        let put = self
            .store
            .cas_put_refresh(&t.user_id, &t.connection_id, record, version);
        put.await.map_err(vault_status)
    }

    async fn recheck(&self, t: &Tracked, kept: Result<CasWrite, Status>) -> Result<Saved, Status> {
        let (uid, conn) = (&t.user_id, &t.connection_id);
        let version = self.store.refresh_version(uid, conn).await;
        if version.map_err(vault_status)?.is_some() {
            return kept.map(|_| Saved::Discarded);
        }
        self.creds.delete(uid, conn).await.map_err(vault_status)?;
        Ok(Saved::Discarded)
    }
}

fn tracked(s: StoredRefresh) -> Tracked {
    Tracked {
        expires_at: s.record.expires_at(),
        user_id: s.user_id,
        connection_id: s.connection_id,
        listed_id: s.record.listed_id,
        refresh_token: s.record.refresh_token,
        version: s.version,
    }
}

#[tonic::async_trait]
impl RefreshSource for VaultSource {
    async fn list(&self) -> Result<Vec<Tracked>, Status> {
        let stored = self.store.list_refresh().await.map_err(vault_status)?;
        Ok(stored.into_iter().map(tracked).collect())
    }

    async fn save(
        &self,
        t: &Tracked,
        r: &Refreshed,
        at: Option<SystemTime>,
    ) -> Result<Saved, Status> {
        let host = self.hosts.get(&t.listed_id);
        let host = host.ok_or_else(|| Status::failed_precondition(NOT_CONFIGURED))?;
        let token = r.refresh_token.clone().unwrap_or(t.refresh_token.clone());
        let held = RefreshRecord::new(t.listed_id.clone(), token.clone(), t.expires_at);
        if self.cas(t, &held, t.version).await? == CasWrite::Conflict {
            return Ok(Saved::Discarded);
        }
        let record = bearer_record(&r.access_token, host);
        let put = self.creds.put(&t.user_id, &t.connection_id, &record).await;
        put.map_err(vault_status)?;
        let fresh = RefreshRecord::new(t.listed_id.clone(), token, at);
        let kept = self.cas(t, &fresh, t.version.saturating_add(1)).await;
        if matches!(kept, Ok(CasWrite::Written)) {
            return Ok(Saved::Stored);
        }
        self.recheck(t, kept).await
    }

    async fn forget(&self, t: &Tracked) -> Result<(), Status> {
        let deleted = self.store.delete_refresh(&t.user_id, &t.connection_id);
        deleted.await.map_err(vault_status)
    }
}

#[cfg(test)]
#[path = "refresh_tests.rs"]
pub(crate) mod tests;
