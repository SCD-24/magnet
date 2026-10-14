//! Shared execution-token key set and the `KeyDistribution` gRPC service that updates it.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::collections::HashSet;
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use exec_token::{KeySet, ED25519_PUBLIC_KEY_LEN};
use guard_proto::guard::v1::key_distribution_server::KeyDistribution;
use guard_proto::guard::v1::{KeySet as ProtoKeySet, PublicKey, PublishKeysResponse};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

/// Workload path of the only identity allowed to publish keys.
pub const GUARD_WORKLOAD: &str = "/policy-guard";

/// Current key set shared between the gRPC publisher and request verification.
///
/// Starts empty, which means "no valid keys" and fails closed.
#[derive(Default)]
pub struct KeyState {
    inner: RwLock<Arc<KeySet>>,
}

impl KeyState {
    /// Creates an empty (fail-closed) state.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Cheap snapshot of the current key set.
    ///
    /// # Panics
    /// Panics if the lock is poisoned.
    #[must_use]
    pub fn snapshot(&self) -> Arc<KeySet> {
        self.inner.read().expect("key lock").clone()
    }

    /// Atomically replaces the whole key set.
    ///
    /// # Panics
    /// Panics if the lock is poisoned.
    pub fn replace(&self, set: KeySet) {
        *self.inner.write().expect("key lock") = Arc::new(set);
    }
}

/// `KeyDistribution` implementation backed by a [`KeyState`].
pub struct KeyPublisher {
    state: Arc<KeyState>,
}

impl KeyPublisher {
    /// Creates a publisher updating `state`.
    #[must_use]
    pub fn new(state: Arc<KeyState>) -> Self {
        Self { state }
    }
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn ts_secs(ts: Option<&prost_types::Timestamp>, what: &str) -> Result<Option<u64>, Status> {
    match ts {
        None => Ok(None),
        Some(t) => u64::try_from(t.seconds)
            .map(Some)
            .map_err(|_| Status::invalid_argument(format!("negative {what}"))),
    }
}

/// Validates one key; `Ok(false)` means valid but expired (dropped).
fn add_key(
    set: &mut KeySet,
    seen: &mut HashSet<String>,
    key: &PublicKey,
    now: u64,
) -> Result<bool, Status> {
    if key.kid.is_empty() || !seen.insert(key.kid.clone()) {
        return Err(Status::invalid_argument("empty or duplicate kid"));
    }
    if key.ed25519.len() != ED25519_PUBLIC_KEY_LEN {
        return Err(Status::invalid_argument("ed25519 key must be 32 bytes"));
    }
    let not_before = ts_secs(key.not_before.as_ref(), "not_before")?.unwrap_or(0);
    let not_after = ts_secs(key.not_after.as_ref(), "not_after")?
        .ok_or_else(|| Status::invalid_argument("missing not_after"))?;
    if !set.insert(&key.kid, &key.ed25519, not_before, not_after) {
        return Err(Status::invalid_argument("invalid ed25519 key"));
    }
    if not_after <= now {
        set.remove(&key.kid);
        return Ok(false);
    }
    Ok(true)
}

fn build_set(keys: &[PublicKey], now: u64) -> Result<(KeySet, u32), Status> {
    let mut set = KeySet::new();
    let mut seen = HashSet::new();
    let mut accepted = 0u32;
    for key in keys {
        if add_key(&mut set, &mut seen, key, now)? {
            accepted += 1;
        }
    }
    Ok((set, accepted))
}

#[tonic::async_trait]
impl KeyDistribution for KeyPublisher {
    async fn publish_keys(
        &self,
        request: Request<ProtoKeySet>,
    ) -> Result<Response<PublishKeysResponse>, Status> {
        let peer = peer_spiffe_id(&request)?;
        if peer.workload() != GUARD_WORKLOAD {
            tracing::warn!(peer = peer.workload(), "non-guard PublishKeys");
            return Err(Status::permission_denied("only policy-guard may publish"));
        }
        let (set, accepted) = build_set(&request.get_ref().keys, unix_now())?;
        self.state.replace(set);
        tracing::info!(accepted, "execution-token key set replaced");
        Ok(Response::new(PublishKeysResponse { accepted }))
    }
}
