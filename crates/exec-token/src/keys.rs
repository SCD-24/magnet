//! Signing keys and the verifier key set.

use std::collections::HashMap;

use pasetors::keys::{AsymmetricKeyPair, AsymmetricPublicKey, AsymmetricSecretKey, Generate};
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

    /// Builds a signing key from a 32-byte Ed25519 seed (deterministic).
    ///
    /// Returns `None` if the derived key pair is rejected by the PASETO library.
    #[must_use]
    pub fn from_secret_bytes(kid: &str, seed: &[u8; 32]) -> Option<Self> {
        let pair = ed25519_compact::KeyPair::from_seed(ed25519_compact::Seed::new(*seed));
        let secret = AsymmetricSecretKey::<V4>::from(&pair.sk[..]).ok()?;
        let public = AsymmetricPublicKey::<V4>::from(&pair.pk[..]).ok()?;
        Some(Self {
            kid: kid.to_string(),
            ed25519: AsymmetricKeyPair { public, secret },
        })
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

#[cfg(test)]
mod seed_tests {
    use super::*;
    use crate::claims::{Claims, Destination, AUDIENCE_EGRESS_PROXY};
    use crate::token::{mint, verify};

    fn claims() -> Claims {
        Claims {
            jti: "j".into(),
            iss: "policy-guard".into(),
            aud: AUDIENCE_EGRESS_PROXY.into(),
            sub: "a".into(),
            uid: "u".into(),
            tid: "t".into(),
            ah: "h".into(),
            bh: None,
            dst: Destination {
                scheme: "https".into(),
                host: "h".into(),
                port: 443,
                method: "GET".into(),
                path_prefix: "/".into(),
            },
            cred: String::new(),
            iat: 1000,
            exp: 1030,
            n: 1,
            rd: None,
        }
    }

    #[test]
    fn seed_is_deterministic_and_signs() {
        let a = SigningKey::from_secret_bytes("k", &[7u8; 32]).unwrap();
        let b = SigningKey::from_secret_bytes("k", &[7u8; 32]).unwrap();
        let c = SigningKey::from_secret_bytes("k", &[8u8; 32]).unwrap();
        assert_eq!(a.public_key_bytes(), b.public_key_bytes());
        assert_ne!(a.public_key_bytes(), c.public_key_bytes());
        let mut set = KeySet::new();
        assert!(set.insert("k", &a.public_key_bytes(), 0, u64::MAX));
        let token = mint(&a, &claims()).unwrap();
        assert!(verify(&token, &set, 1000).is_ok());
    }
}
