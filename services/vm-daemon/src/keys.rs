//! Execution-token keys the daemon trusts. Keys reach the daemon from the Computer Runtime over
//! `KeyDistribution`, but the runtime is not trusted with them: only a key set signed by the
//! key-set root key baked into the VM image is accepted.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use exec_token::{
    verify_key_set, KeySet, TokenError, CLOCK_SKEW_SECS, ED25519_PUBLIC_KEY_LEN, KEY_SET_ROOT_KID,
};
use guard_proto::guard::v1::key_distribution_server::{KeyDistribution, KeyDistributionServer};
use guard_proto::guard::v1::{KeySet as ProtoKeySet, PublishKeysResponse};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

/// Public half of the key-set root key, baked into the image by
/// `deploy/docker/agent-vm.Dockerfile` (build arg `KEYSET_ROOT_PUBKEY`). Deliberately not
/// configurable by env or `/etc/magnet`, which the VM provisioner writes.
pub const KEY_SET_ROOT_PATH: &str = "/usr/local/share/magnet/keyset-root.pub";

/// Current unix time in seconds.
pub(crate) fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Reads the root public key: 64 hex chars (surrounding whitespace ignored) of a raw 32-byte
/// Ed25519 public key. The error names the reason, never the file's content.
pub fn load_root(path: &Path) -> Result<[u8; ED25519_PUBLIC_KEY_LEN], String> {
    let text = std::fs::read_to_string(path)
        .map_err(|e| format!("cannot read {}: {}", path.display(), e.kind()))?;
    let bytes = hex::decode(text.trim()).map_err(|_| "root key is not hex".to_string())?;
    let root: [u8; ED25519_PUBLIC_KEY_LEN] = bytes
        .try_into()
        .map_err(|_| "root key must be 32 bytes".to_string())?;
    if !KeySet::new().insert(KEY_SET_ROOT_KID, &root, 0, u64::MAX) {
        return Err("root key is not a valid Ed25519 public key".into());
    }
    Ok(root)
}

fn refuse(reason: &'static str) -> Status {
    tracing::warn!(reason, "key set refused");
    Status::failed_precondition(reason)
}

#[derive(Default)]
struct Current {
    iat: Option<u64>,
    exp: u64,
    keys: Arc<KeySet>,
}

/// The keys of the newest root-signed key set. Starts empty (fail closed).
pub struct TrustedKeys {
    root: Option<[u8; ED25519_PUBLIC_KEY_LEN]>,
    current: RwLock<Current>,
}

impl TrustedKeys {
    /// Creates an empty state verifying sets against `root`; `None` refuses every set.
    #[must_use]
    pub fn new(root: Option<[u8; ED25519_PUBLIC_KEY_LEN]>) -> Self {
        Self {
            root,
            current: RwLock::new(Current::default()),
        }
    }

    /// Cheap snapshot of the keys trusted at `now`: empty once the held set is past its
    /// `exp` + [`CLOCK_SKEW_SECS`], until a fresh signed set arrives.
    ///
    /// # Panics
    /// Panics if the lock is poisoned.
    #[must_use]
    pub fn snapshot(&self, now: u64) -> Arc<KeySet> {
        let current = self.current.read().expect("key lock");
        if now > current.exp.saturating_add(CLOCK_SKEW_SECS) {
            return Arc::new(KeySet::new());
        }
        current.keys.clone()
    }

    /// Accepts a root-signed key set at `now` and returns how many of its keys are not yet past
    /// `not_after`. A valid set older (smaller `iat`) than the one held is ignored: `Ok(0)`, the
    /// newer keys stay. Every refusal keeps the keys already trusted.
    ///
    /// # Panics
    /// Panics if the lock is poisoned.
    pub fn accept(&self, signed: &str, now: u64) -> Result<u32, Status> {
        let Some(root) = self.root.as_ref() else {
            return Err(refuse("key_set_root_missing"));
        };
        if signed.is_empty() {
            return Err(refuse("key_set_unsigned"));
        }
        let (claims, keys) = verify_key_set(signed, root, now).map_err(|e| match e {
            TokenError::Invalid => refuse("key_set_invalid"),
            TokenError::Expired => refuse("key_set_expired"),
        })?;
        let mut current = self.current.write().expect("key lock");
        if let Some(held) = current.iat.filter(|held| claims.iat < *held) {
            tracing::info!(iat = claims.iat, held, "older key set ignored, newer kept");
            return Ok(0);
        }
        *current = Current {
            iat: Some(claims.iat),
            exp: claims.exp,
            keys: Arc::new(keys),
        };
        let live = claims.keys.iter().filter(|k| k.naf > now).count();
        let accepted = u32::try_from(live).unwrap_or(u32::MAX);
        tracing::info!(accepted, iat = claims.iat, "root-signed key set accepted");
        Ok(accepted)
    }
}

/// `KeyDistribution` of the daemon: the Computer Runtime relays the Policy Guard's key set.
///
/// Only `signed_key_set` is read. The unsigned `keys` field is ignored entirely: the runtime
/// relaying it is not trusted to choose the keys, the root key baked into the image is.
pub struct RootedKeyPublisher {
    keys: Arc<TrustedKeys>,
}

impl RootedKeyPublisher {
    /// Creates a publisher updating `keys`.
    #[must_use]
    pub fn new(keys: Arc<TrustedKeys>) -> Self {
        Self { keys }
    }

    /// Wraps the publisher for a tonic server.
    #[must_use]
    pub fn into_server(self) -> KeyDistributionServer<Self> {
        KeyDistributionServer::new(self)
    }
}

#[tonic::async_trait]
impl KeyDistribution for RootedKeyPublisher {
    async fn publish_keys(
        &self,
        request: Request<ProtoKeySet>,
    ) -> Result<Response<PublishKeysResponse>, Status> {
        crate::api::check_caller(&peer_spiffe_id(&request)?)?;
        let accepted = self
            .keys
            .accept(&request.get_ref().signed_key_set, unix_now())?;
        Ok(Response::new(PublishKeysResponse { accepted }))
    }
}
