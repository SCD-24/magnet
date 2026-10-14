//! Signing keys loaded from `GUARD_SIGNING_KEY_DIR` and the rotation rule.

use std::fmt;
use std::path::Path;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use exec_token::SigningKey;
use guard_proto::guard::v1::{KeySet, PublicKey};
use serde_json::Value;

/// A key must be valid for this long before it signs, so verifiers have it first.
pub const ROTATION_LEAD_SECS: u64 = 120;
/// DER prefix of a PKCS#8 Ed25519 private key (followed by the 32-byte seed).
const PKCS8_ED25519_PREFIX: [u8; 16] = [
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
];
/// Length of an Ed25519 seed.
const SEED_LEN: usize = 32;

/// Failure loading signing keys.
#[derive(Debug)]
pub struct KeyError(pub String);

impl fmt::Display for KeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "signing key error: {}", self.0)
    }
}

impl std::error::Error for KeyError {}

/// A signing key with its validity window (unix seconds).
pub struct LoadedKey {
    /// The signing key (its `kid` goes in the token footer).
    pub signing: SigningKey,
    /// First instant the key is valid for verification.
    pub not_before: u64,
    /// Last instant the key is valid.
    pub not_after: u64,
}

/// All configured signing keys.
pub struct Keyring {
    keys: Vec<LoadedKey>,
}

fn parse_pem(pem: &str) -> Result<[u8; SEED_LEN], KeyError> {
    let body: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
    let der = STANDARD
        .decode(body.trim())
        .map_err(|_| KeyError("pem is not base64".into()))?;
    der.strip_prefix(&PKCS8_ED25519_PREFIX[..])
        .and_then(|s| <[u8; SEED_LEN]>::try_from(s).ok())
        .ok_or_else(|| KeyError("not a PKCS#8 Ed25519 key".into()))
}

fn window(path: &Path) -> Result<(u64, u64), KeyError> {
    let text = std::fs::read_to_string(path).map_err(|e| KeyError(format!("sidecar: {e}")))?;
    let v: Value = serde_json::from_str(&text).map_err(|_| KeyError("sidecar json".into()))?;
    let get = |k: &str| v.get(k).and_then(Value::as_u64);
    Ok((
        get("not_before").ok_or_else(|| KeyError("missing not_before".into()))?,
        get("not_after").ok_or_else(|| KeyError("missing not_after".into()))?,
    ))
}

fn load_key(pem_path: &Path) -> Result<LoadedKey, KeyError> {
    let kid = pem_path
        .file_stem()
        .and_then(std::ffi::OsStr::to_str)
        .ok_or_else(|| KeyError("bad file name".into()))?;
    let pem = std::fs::read_to_string(pem_path).map_err(|e| KeyError(format!("{kid}: {e}")))?;
    let seed = parse_pem(&pem)?;
    let signing = SigningKey::from_secret_bytes(kid, &seed)
        .ok_or_else(|| KeyError(format!("{kid}: unusable key")))?;
    let (not_before, not_after) = window(&pem_path.with_extension("json"))?;
    Ok(LoadedKey {
        signing,
        not_before,
        not_after,
    })
}

impl Keyring {
    /// Builds a keyring from already-loaded keys.
    #[must_use]
    pub fn new(keys: Vec<LoadedKey>) -> Self {
        Self { keys }
    }

    /// Loads every `<kid>.pem` (+ `<kid>.json` sidecar) from `dir`.
    pub fn load_dir(dir: &Path) -> Result<Self, KeyError> {
        let entries = std::fs::read_dir(dir).map_err(|e| KeyError(format!("read dir: {e}")))?;
        let mut keys = Vec::new();
        for entry in entries {
            let path = entry.map_err(|e| KeyError(e.to_string()))?.path();
            if path.extension().is_some_and(|e| e == "pem") {
                keys.push(load_key(&path)?);
            }
        }
        Ok(Self { keys })
    }

    /// The newest key whose `not_before` is at least [`ROTATION_LEAD_SECS`] old and unexpired.
    #[must_use]
    pub fn active(&self, now: u64) -> Option<&LoadedKey> {
        let cutoff = now.saturating_sub(ROTATION_LEAD_SECS);
        self.keys
            .iter()
            .filter(|k| k.not_before <= cutoff && now < k.not_after)
            .max_by_key(|k| k.not_before)
    }

    /// The full set of unexpired public keys, including keys not yet active.
    #[must_use]
    pub fn key_set(&self, now: u64) -> KeySet {
        let ts = |s: u64| prost_types::Timestamp {
            seconds: i64::try_from(s).unwrap_or(i64::MAX),
            nanos: 0,
        };
        let keys = self
            .keys
            .iter()
            .filter(|k| now < k.not_after)
            .map(|k| PublicKey {
                kid: k.signing.kid.clone(),
                ed25519: k.signing.public_key_bytes().to_vec(),
                not_before: Some(ts(k.not_before)),
                not_after: Some(ts(k.not_after)),
            })
            .collect();
        KeySet { keys }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(kid: &str, seed: u8, nb: u64, na: u64) -> LoadedKey {
        LoadedKey {
            signing: SigningKey::from_secret_bytes(kid, &[seed; 32]).unwrap(),
            not_before: nb,
            not_after: na,
        }
    }

    #[test]
    fn newer_than_lead_published_not_used() {
        let ring = Keyring::new(vec![key("old", 1, 0, 10_000), key("new", 2, 950, 20_000)]);
        // now = 1000: `new` is only 50 s old (< 120 s lead).
        assert_eq!(ring.active(1000).unwrap().signing.kid, "old");
        assert_eq!(ring.key_set(1000).keys.len(), 2);
        assert_eq!(ring.active(1070).unwrap().signing.kid, "new");
    }

    #[test]
    fn old_key_published_until_not_after() {
        let ring = Keyring::new(vec![key("old", 1, 0, 2000), key("new", 2, 500, 20_000)]);
        assert_eq!(ring.key_set(1999).keys.len(), 2);
        assert_eq!(ring.key_set(2000).keys.len(), 1);
        assert_eq!(ring.active(1999).unwrap().signing.kid, "new");
    }

    #[test]
    fn no_active_key_when_all_too_new_or_expired() {
        let ring = Keyring::new(vec![key("a", 1, 990, 5000), key("b", 2, 0, 900)]);
        assert!(ring.active(1000).is_none());
    }

    #[test]
    fn pem_round_trip() {
        let mut der = PKCS8_ED25519_PREFIX.to_vec();
        der.extend_from_slice(&[9u8; 32]);
        let pem = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            STANDARD.encode(der)
        );
        assert_eq!(parse_pem(&pem).unwrap(), [9u8; 32]);
        assert!(parse_pem("-----BEGIN-----\nAAAA\n-----END-----").is_err());
    }
}
