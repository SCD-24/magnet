//! The key-set root key loaded from `GUARD_KEYSET_ROOT_KEY_DIR`, which signs every published
//! key set so VM daemons can trust it through a relay.

use std::path::Path;

use exec_token::{
    KeySetClaims, MintError, PublishedKey, SigningKey, AUDIENCE_KEY_SET, KEY_SET_ROOT_KID,
    MAX_KEY_SET_TTL_SECS,
};
use guard_proto::guard::v1::KeySet;

use super::keys::{check_private, parse_pem, KeyError};

/// File name of the root key (PKCS#8 Ed25519 PEM) inside the root key directory.
pub const ROOT_KEY_FILE: &str = "root.pem";
/// Issuer of signed key sets.
const KEY_SET_ISSUER: &str = "policy-guard";

/// Loads `<dir>/root.pem` as the key-set root key; refuses a file with group/other access.
pub fn load_root_key(dir: &Path) -> Result<SigningKey, KeyError> {
    let path = dir.join(ROOT_KEY_FILE);
    check_private(&path)?;
    let pem =
        std::fs::read_to_string(&path).map_err(|e| KeyError(format!("{}: {e}", path.display())))?;
    let seed = parse_pem(&pem)?;
    SigningKey::from_secret_bytes(KEY_SET_ROOT_KID, &seed)
        .ok_or_else(|| KeyError(format!("{}: unusable key", path.display())))
}

fn secs(ts: Option<&prost_types::Timestamp>) -> u64 {
    ts.map_or(0, |t| u64::try_from(t.seconds).unwrap_or(0))
}

/// Signs `set` with the root key as a key set valid from `now` for [`MAX_KEY_SET_TTL_SECS`].
/// The result is a secret-free but authoritative token: never log it.
pub fn sign_key_set(root: &SigningKey, set: &KeySet, now: u64) -> Result<String, MintError> {
    let keys = set
        .keys
        .iter()
        .map(|k| PublishedKey {
            kid: k.kid.clone(),
            ed25519: hex::encode(&k.ed25519),
            nbf: secs(k.not_before.as_ref()),
            naf: secs(k.not_after.as_ref()),
        })
        .collect();
    exec_token::mint_key_set(
        root,
        &KeySetClaims {
            iss: KEY_SET_ISSUER.into(),
            aud: AUDIENCE_KEY_SET.into(),
            iat: now,
            exp: now.saturating_add(MAX_KEY_SET_TTL_SECS),
            keys,
        },
    )
}

#[cfg(test)]
mod tests {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;

    use super::super::keys::PKCS8_ED25519_PREFIX;
    use super::super::{Keyring, LoadedKey};
    use super::*;

    fn root_dir(mode: u32, seed: u8) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("guard-root-key-{}", ulid::Ulid::generate()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut der = PKCS8_ED25519_PREFIX.to_vec();
        der.extend_from_slice(&[seed; 32]);
        let pem = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            STANDARD.encode(der)
        );
        let path = dir.join(ROOT_KEY_FILE);
        std::fs::write(&path, pem).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
        dir
    }

    #[cfg(unix)]
    #[test]
    fn owner_only_root_key_loads_with_the_root_kid() {
        let dir = root_dir(0o600, 5);
        let root = load_root_key(&dir).unwrap();
        let expected = SigningKey::from_secret_bytes(KEY_SET_ROOT_KID, &[5u8; 32]).unwrap();
        assert_eq!(root.kid, KEY_SET_ROOT_KID);
        assert_eq!(root.public_key_bytes(), expected.public_key_bytes());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn group_or_other_readable_root_key_refused() {
        let dir = root_dir(0o644, 5);
        let err = load_root_key(&dir).err().unwrap();
        assert!(err.0.contains(ROOT_KEY_FILE), "{}", err.0);
        assert!(!err.0.contains("BEGIN"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_root_key_refused() {
        let dir = std::env::temp_dir().join(format!("guard-root-key-{}", ulid::Ulid::generate()));
        let err = load_root_key(&dir).err().unwrap();
        assert!(err.0.contains(ROOT_KEY_FILE), "{}", err.0);
    }

    #[test]
    fn signed_set_verifies_with_the_root_public_key() {
        let root = SigningKey::from_secret_bytes(KEY_SET_ROOT_KID, &[5u8; 32]).unwrap();
        let ring = Keyring::new(vec![
            LoadedKey {
                signing: SigningKey::from_secret_bytes("a", &[1u8; 32]).unwrap(),
                not_before: 100,
                not_after: 50_000,
            },
            LoadedKey {
                signing: SigningKey::from_secret_bytes("b", &[2u8; 32]).unwrap(),
                not_before: 900,
                not_after: 90_000,
            },
        ]);
        let now = 1000;
        let token = sign_key_set(&root, &ring.key_set(now), now).unwrap();
        let (claims, _) =
            exec_token::verify_key_set(&token, &root.public_key_bytes(), now).unwrap();
        assert_eq!(claims.iat, now);
        assert_eq!(claims.exp, now + MAX_KEY_SET_TTL_SECS);
        let mut got: Vec<_> = claims
            .keys
            .iter()
            .map(|k| (k.kid.as_str(), k.nbf, k.naf))
            .collect();
        got.sort_unstable();
        assert_eq!(got, [("a", 100, 50_000), ("b", 900, 90_000)]);
        let other = SigningKey::generate(KEY_SET_ROOT_KID);
        assert!(exec_token::verify_key_set(&token, &other.public_key_bytes(), now).is_err());
    }
}
