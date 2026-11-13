//! Signing keys loaded from `GUARD_SIGNING_KEY_DIR` and the rotation rule.

use std::fmt;
use std::path::Path;
use std::sync::{Arc, PoisonError, RwLock};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use exec_token::{SigningKey, MAX_TOKEN_TTL_SECS};
use guard_proto::guard::v1::{KeySet, PublicKey};
use serde_json::Value;

/// A key must be valid for this long before it signs, so verifiers have it first.
pub const ROTATION_LEAD_SECS: u64 = 120;
/// DER prefix of a PKCS#8 Ed25519 private key (followed by the 32-byte seed).
pub(super) const PKCS8_ED25519_PREFIX: [u8; 16] = [
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
];
/// Length of an Ed25519 seed.
const SEED_LEN: usize = 32;
/// Permission bits that must not be set on a private key file (group and other).
#[cfg(unix)]
const GROUP_OTHER_MODE_MASK: u32 = 0o077;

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

pub(super) fn parse_pem(pem: &str) -> Result<[u8; SEED_LEN], KeyError> {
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

#[cfg(unix)]
pub(super) fn check_private(path: &Path) -> Result<(), KeyError> {
    use std::os::unix::fs::PermissionsExt;
    let meta = std::fs::metadata(path).map_err(|e| KeyError(format!("{}: {e}", path.display())))?;
    let mode = meta.permissions().mode();
    if mode & GROUP_OTHER_MODE_MASK != 0 {
        return Err(KeyError(format!(
            "{}: private key grants group/other access (mode {:o})",
            path.display(),
            mode & 0o777
        )));
    }
    Ok(())
}

#[cfg(not(unix))]
pub(super) fn check_private(_: &Path) -> Result<(), KeyError> {
    Ok(())
}

fn load_key(pem_path: &Path) -> Result<LoadedKey, KeyError> {
    let kid = pem_path
        .file_stem()
        .and_then(std::ffi::OsStr::to_str)
        .ok_or_else(|| KeyError("bad file name".into()))?;
    check_private(pem_path)?;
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

    /// The newest key whose `not_before` is at least [`ROTATION_LEAD_SECS`] old and which
    /// stays valid for a whole token lifetime ([`MAX_TOKEN_TTL_SECS`]).
    #[must_use]
    pub fn active(&self, now: u64) -> Option<&LoadedKey> {
        let cutoff = now.saturating_sub(ROTATION_LEAD_SECS);
        let needed_until = now.saturating_add(MAX_TOKEN_TTL_SECS);
        self.keys
            .iter()
            .filter(|k| k.not_before <= cutoff && k.not_after >= needed_until)
            .max_by_key(|k| k.not_before)
    }

    /// The newest key whose `not_before` is at least [`ROTATION_LEAD_SECS`] old and which
    /// stays valid until `until`.
    #[must_use]
    pub fn active_until(&self, now: u64, until: u64) -> Option<&LoadedKey> {
        let cutoff = now.saturating_sub(ROTATION_LEAD_SECS);
        self.keys
            .iter()
            .filter(|k| k.not_before <= cutoff && k.not_after >= until)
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
        KeySet {
            keys,
            ..Default::default()
        }
    }
}

/// A keyring that can be swapped atomically when the key directory is reloaded.
#[derive(Clone)]
pub struct SharedKeyring(Arc<RwLock<Arc<Keyring>>>);

impl SharedKeyring {
    /// Wraps an initial keyring.
    #[must_use]
    pub fn new(ring: Keyring) -> Self {
        Self(Arc::new(RwLock::new(Arc::new(ring))))
    }

    /// The current keyring.
    #[must_use]
    pub fn current(&self) -> Arc<Keyring> {
        self.0
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Reloads `dir`; on failure the previous keyring stays in place.
    pub fn reload(&self, dir: &Path) -> Result<(), KeyError> {
        let ring = Arc::new(Keyring::load_dir(dir)?);
        *self.0.write().unwrap_or_else(PoisonError::into_inner) = ring;
        Ok(())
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
    fn active_key_must_outlive_a_token() {
        let now = 10_000;
        let short = Keyring::new(vec![key("k", 1, 0, now + MAX_TOKEN_TTL_SECS - 1)]);
        assert!(short.active(now).is_none());
        let enough = Keyring::new(vec![key("k", 1, 0, now + MAX_TOKEN_TTL_SECS)]);
        assert!(enough.active(now).is_some());
    }

    #[test]
    fn active_until_needs_a_key_valid_until_the_given_instant() {
        let ring = Keyring::new(vec![key("long", 1, 0, 5000), key("short", 2, 500, 2000)]);
        assert_eq!(ring.active_until(1000, 2000).unwrap().signing.kid, "short");
        assert_eq!(ring.active_until(1000, 2001).unwrap().signing.kid, "long");
        assert!(ring.active_until(1000, 5001).is_none());
    }

    #[test]
    fn active_until_respects_the_rotation_lead() {
        let ring = Keyring::new(vec![key("old", 1, 0, 10_000), key("new", 2, 950, 20_000)]);
        assert_eq!(ring.active_until(1000, 1500).unwrap().signing.kid, "old");
        assert_eq!(ring.active_until(1070, 1500).unwrap().signing.kid, "new");
        assert!(Keyring::new(vec![key("new", 2, 950, 20_000)])
            .active_until(1000, 1500)
            .is_none());
    }

    fn pem_text(seed: u8) -> String {
        let mut der = PKCS8_ED25519_PREFIX.to_vec();
        der.extend_from_slice(&[seed; 32]);
        format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            STANDARD.encode(der)
        )
    }

    fn key_dir(mode: u32) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("guard-keys-{}", ulid::Ulid::generate()));
        std::fs::create_dir_all(&dir).unwrap();
        let pem = dir.join("k1.pem");
        std::fs::write(&pem, pem_text(7)).unwrap();
        std::fs::set_permissions(&pem, std::fs::Permissions::from_mode(mode)).unwrap();
        std::fs::write(dir.join("k1.json"), r#"{"not_before":0,"not_after":99}"#).unwrap();
        dir
    }

    #[cfg(unix)]
    #[test]
    fn group_or_other_readable_key_refused() {
        let dir = key_dir(0o644);
        let err = Keyring::load_dir(&dir).err().unwrap();
        assert!(err.0.contains("k1.pem"), "{}", err.0);
        assert!(!err.0.contains("BEGIN"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn owner_only_key_loads_and_reload_failure_keeps_previous() {
        let dir = key_dir(0o600);
        let shared = SharedKeyring::new(Keyring::load_dir(&dir).unwrap());
        assert_eq!(shared.current().key_set(0).keys.len(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(shared.reload(&dir).is_err());
        assert_eq!(shared.current().key_set(0).keys.len(), 1);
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
