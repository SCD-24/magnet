//! Pending authorizations: PKCE (S256) and single-use `state` values.

// `tonic::Status` is the error type fixed by the generated service trait.
#![allow(clippy::result_large_err)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::rand_core::UnwrapErr;
use rand::rngs::SysRng;
use rand::Rng;
use sha2::{Digest, Sha256};
use tonic::Status;

use crate::vault::Secret;

/// How long an issued `state` stays valid: 10 minutes.
pub const STATE_TTL: Duration = Duration::from_mins(10);
/// CSPRNG bytes behind each `state` and PKCE verifier (43 base64url characters, RFC 7636 4.1).
const RANDOM_BYTES: usize = 32;
/// Most authorizations pending at once; bounds memory.
const MAX_PENDING: usize = 10_000;
/// One refusal for an unknown, replayed, expired or foreign `state`, so none can be told apart.
const STATE_REFUSED: &str = "state_invalid_or_expired";

/// Reads the current time; injected so tests control expiry.
pub type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;

/// Base64url (no padding) of `RANDOM_BYTES` from the OS CSPRNG.
pub fn random_token() -> String {
    let mut bytes = [0u8; RANDOM_BYTES];
    UnwrapErr(SysRng).fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// PKCE S256 code challenge of `verifier` (RFC 7636 4.2).
#[must_use]
pub fn s256_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// One issued authorization awaiting its code. `verifier` is a secret.
pub struct Pending {
    pub user_id: String,
    pub connection_id: String,
    pub listed_id: String,
    /// Whether write scopes were requested.
    pub write: bool,
    pub verifier: Secret,
}

type PendingMap = HashMap<String, (Pending, Instant)>;

/// Issued `state` values: single-use, bound to user and connection, valid for [`STATE_TTL`].
pub struct StateStore {
    pending: Mutex<PendingMap>,
    clock: Clock,
}

fn expired(issued: Instant, now: Instant) -> bool {
    now.saturating_duration_since(issued) >= STATE_TTL
}

impl StateStore {
    /// An empty store timed by `clock`.
    #[must_use]
    pub fn new(clock: Clock) -> Self {
        let pending = Mutex::default();
        Self { pending, clock }
    }

    pub(crate) fn lock(&self) -> MutexGuard<'_, PendingMap> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn issue(&self, pending: Pending) -> Result<String, Status> {
        let now = (self.clock)();
        let mut map = self.lock();
        map.retain(|_, (_, issued)| !expired(*issued, now));
        if map.len() >= MAX_PENDING {
            return Err(Status::resource_exhausted(
                "too_many_pending_authorizations",
            ));
        }
        let state = random_token();
        map.insert(state.clone(), (pending, now));
        Ok(state)
    }

    /// Removes `state` whatever the outcome, so it is never accepted twice.
    pub fn take(&self, state: &str, user_id: &str) -> Result<Pending, Status> {
        let now = (self.clock)();
        let taken = self.lock().remove(state);
        match taken {
            Some((p, issued)) if p.user_id == user_id && !expired(issued, now) => Ok(p),
            _ => Err(Status::failed_precondition(STATE_REFUSED)),
        }
    }
}
