//! Signing keys and the verifier key set.

use std::collections::HashMap;

use pasetors::keys::{AsymmetricKeyPair, AsymmetricPublicKey, Generate};
use pasetors::version4::V4;

/// Length of a raw Ed25519 public key.
pub const ED25519_PUBLIC_KEY_LEN: usize = 32;

/// A signing key identified by `kid`.
pub struct SigningKey {
    /// Key id placed in the token footer.
    pub kid: String,
    pub(crate) ed25519: AsymmetricKeyPair<V4>,
}

impl SigningKey {
    /// Generates a fresh Ed25519 signing key.
    ///
    /// # Panics
    /// Panics if the OS random source fails.
    #[must_use]
    pub fn generate(kid: &str) -> Self {
        let ed25519 = AsymmetricKeyPair::<V4>::generate().expect("os rng available");
        Self {
            kid: kid.to_string(),
            ed25519,
        }
    }

    /// Raw 32-byte public key, for publishing to verifiers.
    #[must_use]
    pub fn public_key_bytes(&self) -> [u8; ED25519_PUBLIC_KEY_LEN] {
        let mut out = [0u8; ED25519_PUBLIC_KEY_LEN];
        out.copy_from_slice(self.ed25519.public.as_bytes());
        out
    }
}

pub(crate) struct KeyEntry {
    pub(crate) key: AsymmetricPublicKey<V4>,
    pub(crate) not_before: u64,
    pub(crate) not_after: u64,
}

/// Public keys by `kid`, each with a validity window (unix seconds).
#[derive(Default)]
pub struct KeySet {
    pub(crate) keys: HashMap<String, KeyEntry>,
}

impl KeySet {
    /// Empty key set.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Inserts a raw Ed25519 public key; returns false if the bytes are invalid.
    pub fn insert(&mut self, kid: &str, public: &[u8], not_before: u64, not_after: u64) -> bool {
        let Ok(key) = AsymmetricPublicKey::<V4>::from(public) else {
            return false;
        };
        self.keys.insert(
            kid.to_string(),
            KeyEntry {
                key,
                not_before,
                not_after,
            },
        );
        true
    }

    /// Removes a key by `kid`.
    pub fn remove(&mut self, kid: &str) {
        self.keys.remove(kid);
    }

    /// True when no keys are present.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }
}
