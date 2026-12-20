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

pub const STATE_TTL: Duration = Duration::from_mins(10);
const RANDOM_BYTES: usize = 32;
const MAX_PENDING: usize = 10_000;
const STATE_REFUSED: &str = "state_invalid_or_expired";

pub type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;

pub fn random_token() -> String {
    let mut bytes = [0u8; RANDOM_BYTES];
    UnwrapErr(SysRng).fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

#[must_use]
pub fn s256_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

pub struct Pending {
    pub user_id: String,
    pub connection_id: String,
    pub listed_id: String,
    pub write: bool,
    pub verifier: Secret,
}

type PendingMap = HashMap<String, (Pending, Instant)>;

pub struct StateStore {
    pending: Mutex<PendingMap>,
    clock: Clock,
}

fn expired(issued: Instant, now: Instant) -> bool {
    now.saturating_duration_since(issued) >= STATE_TTL
}

impl StateStore {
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

    pub fn take(&self, state: &str, user_id: &str) -> Result<Pending, Status> {
        let now = (self.clock)();
        let taken = self.lock().remove(state);
        match taken {
            Some((p, issued)) if p.user_id == user_id && !expired(issued, now) => Ok(p),
            _ => Err(Status::failed_precondition(STATE_REFUSED)),
        }
    }
}
