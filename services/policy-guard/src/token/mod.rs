//! Execution-token signing: key loading, rotation, minting and key push.

mod keys;
mod push;

use std::time::{SystemTime, UNIX_EPOCH};

use exec_token::Claims;

pub use keys::{KeyError, Keyring, LoadedKey, SharedKeyring, ROTATION_LEAD_SECS};
pub use push::{next_delay, push_bounded, push_once, run_push_loop, PUSH_TIMEOUT};

/// Current unix time in seconds.
#[must_use]
pub fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// No usable signing key, or signing failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MintFailure {
    /// No key is active at this time.
    NoActiveKey,
    /// The token library refused to sign.
    Sign,
}

/// A minted token with the key id that signed it.
pub struct Minted {
    /// The serialized token (secret: never log).
    pub token: String,
    /// Signing key id.
    pub kid: String,
}

/// Mints `claims` with the active key at `now`.
pub fn mint(keyring: &Keyring, claims: &Claims, now: u64) -> Result<Minted, MintFailure> {
    let key = keyring.active(now).ok_or(MintFailure::NoActiveKey)?;
    let token = exec_token::mint(&key.signing, claims).map_err(|_| MintFailure::Sign)?;
    Ok(Minted {
        token,
        kid: key.signing.kid.clone(),
    })
}
