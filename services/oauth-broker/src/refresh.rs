//! Access-token refresh: one pass finds the connections whose token expires within
//! [`REFRESH_LEEWAY`], trades each refresh token for a new access token, and marks a connection
//! `needs_reconnect` in the tool registry when the provider refuses the refresh token, and
//! forgets it. Token endpoint, registry, refresh state and clock are injected; no token is ever
//! logged. [`VaultSource`] is the refresh state kept in the vault, written with check-and-set so
//! a Revoke or reconnect during a refresh wins over the refreshed token.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use tonic::Status;

use crate::grpc::vault_status;
use crate::oauth::{bearer_record, NOT_CONFIGURED};
use crate::provider::Provider;
use crate::vault::{CasWrite, CredentialVault, RefreshRecord, RefreshStore, Secret, StoredRefresh};

/// A token is refreshed once it expires within this long: 5 minutes.
pub const REFRESH_LEEWAY: Duration = Duration::from_mins(5);
/// Registry `SetConnectionStatus` value for a connection the user must authorize again.
pub const NEEDS_RECONNECT: &str = "needs_reconnect";

/// Reads the wall-clock time; injected so tests control expiry.
pub type WallClock = Arc<dyn Fn() -> SystemTime + Send + Sync>;

/// One connection with a refresh token. `refresh_token` is a secret.
#[derive(Debug, Clone)]
pub struct Tracked {
    pub user_id: String,
    pub connection_id: String,
    pub listed_id: String,
    pub refresh_token: Secret,
    /// `None` when the provider gave no lifetime: never refreshed.
    pub expires_at: Option<SystemTime>,
    /// Version of the refresh state when listed; a write expecting it fails once it changed.
    pub version: u64,
}

/// What the token endpoint answered to a code exchange or a refresh. Both tokens are secrets.
#[derive(Debug, Clone)]
pub struct Refreshed {
    pub access_token: Secret,
    /// A rotated refresh token; `None` keeps the stored one.
    pub refresh_token: Option<Secret>,
    /// Lifetime of the access token; `None` when the provider gave none.
    pub expires_in: Option<Duration>,
}

/// Why a refresh produced no token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefreshError {
    /// The provider no longer accepts the refresh token: the user must connect again.
    Refused,
    /// Anything else (network error, 5xx, other status, unconfigured provider); retry later.
    Unavailable,
}

/// Redeems refresh tokens at the token endpoint of a listed connector.
#[tonic::async_trait]
pub trait TokenRefresher: Send + Sync {
    /// Trades `refresh_token` for a new access token at the provider `listed_id`.
    async fn refresh(
        &self,
        listed_id: &str,
        refresh_token: &Secret,
    ) -> Result<Refreshed, RefreshError>;
}

/// The tool registry's `ToolAdmin.SetConnectionStatus`.
#[tonic::async_trait]
pub trait RegistryStatus: Send + Sync {
    /// Sets connection `connection_id` of `user_id` to `status`.
    async fn set_status(
        &self,
        user_id: &str,
        connection_id: &str,
        status: &str,
    ) -> Result<(), Status>;
}

/// Whether a refreshed token was kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Saved {
    /// The new access token is stored.
    Stored,
    /// The connection was revoked or reconnected during the refresh; the token was dropped.
    Discarded,
}

/// Where refresh state lives (vault for tokens, a store for expiry).
#[tonic::async_trait]
pub trait RefreshSource: Send + Sync {
    /// The connections to keep fresh. A connection marked `needs_reconnect` must not be listed.
    async fn list(&self) -> Result<Vec<Tracked>, Status>;
    /// Stores the new access token, the rotated refresh token if any, and the new expiry, unless
    /// the refresh state changed since it was listed.
    async fn save(
        &self,
        tracked: &Tracked,
        refreshed: &Refreshed,
        expires_at: Option<SystemTime>,
    ) -> Result<Saved, Status>;
    /// Stops tracking `tracked`, so it is not listed again.
    async fn forget(&self, tracked: &Tracked) -> Result<(), Status>;
}

/// What happened to the connections of one pass.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PassReport {
    pub refreshed: u32,
    pub marked_needs_reconnect: u32,
    /// Token endpoint unavailable; tried again on the next pass.
    pub deferred: u32,
    /// Refreshed, but the connection was revoked or reconnected meanwhile; token dropped.
    pub discarded: u32,
    /// Refreshed or refused, but storing the token or marking the registry failed.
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

/// True once `tracked` expires within [`REFRESH_LEEWAY`] of `now`, or already has. Never for a
/// token without an expiry.
fn is_due(tracked: &Tracked, now: SystemTime) -> bool {
    let horizon = now.checked_add(REFRESH_LEEWAY);
    let due = |at| horizon.is_none_or(|h| h >= at);
    tracked.expires_at.is_some_and(due)
}

/// Runs refresh passes over the connections of a [`RefreshSource`].
pub struct Refresher {
    source: Arc<dyn RefreshSource>,
    tokens: Arc<dyn TokenRefresher>,
    registry: Arc<dyn RegistryStatus>,
    clock: WallClock,
}

impl Refresher {
    /// Creates the refresher; `clock` decides which tokens are due.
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

    /// Refreshes every due connection once. Never fails: a connection's failure is logged,
    /// counted in the report, and does not stop the others.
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

/// [`RefreshSource`] over the vault: refresh records under `users/<uid>/oauth/`; a refreshed
/// access token is rewritten at `users/<uid>/creds/conn.<id>`, pinned to the connector's host.
pub struct VaultSource {
    creds: Arc<dyn CredentialVault>,
    store: Arc<dyn RefreshStore>,
    /// Pinned host of each configured listed connector.
    hosts: HashMap<String, String>,
}

impl VaultSource {
    /// Tracks the refresh records of `store`; tokens are pinned to the hosts of `providers`.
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

    /// Writes `record` only while the refresh state is still at `version`.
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

    /// After the last write did not land: when the refresh state is gone (a Revoke), the
    /// credential just written is deleted again; when it is there, a reconnect wrote newer
    /// state and its credential is kept, unless the write itself failed (`kept` is an error).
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

    /// Check-and-set from the listed version. The refresh token (rotated or not) is written
    /// first with the old expiry: when that write is rejected the state changed, and the
    /// refreshed token is dropped unwritten; a failed credential write is retried next pass with
    /// the token the provider now accepts. Then the credential, then the new expiry; when that
    /// last write does not land, [`VaultSource::recheck`] settles a Revoke or reconnect.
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
