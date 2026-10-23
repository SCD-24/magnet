//! Key sets signed by the key-set root key: PASETO `v4.public` tokens minted
//! by policy-guard and verified by the VM daemon, which trusts the root key
//! baked into its image instead of the runtime that relays the set.

use pasetors::version4::PublicToken;
use serde::{Deserialize, Serialize};

use crate::keys::{KeySet, SigningKey, ED25519_PUBLIC_KEY_LEN};
use crate::token::{open_payload, MintError, TokenError, CLOCK_SKEW_SECS};

/// The audience of signed key sets.
pub const AUDIENCE_KEY_SET: &str = "vm-daemon-keys";

/// The `kid` of the key-set root key, placed in the token footer.
pub const KEY_SET_ROOT_KID: &str = "keyset-root";

/// Maximum signed key set lifetime (`exp - iat`) in seconds.
pub const MAX_KEY_SET_TTL_SECS: u64 = 3600;

/// One published verification key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishedKey {
    /// Key id.
    pub kid: String,
    /// Lowercase hex of the raw 32-byte Ed25519 public key.
    pub ed25519: String,
    /// Not before, unix seconds.
    pub nbf: u64,
    /// Not after, unix seconds.
    pub naf: u64,
}

/// Claims of a signed key set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeySetClaims {
    /// Issuer.
    pub iss: String,
    /// Audience, `vm-daemon-keys`.
    pub aud: String,
    /// Issued at, unix seconds.
    pub iat: u64,
    /// Expiry, unix seconds.
    pub exp: u64,
    /// The published keys. Empty revokes every key.
    pub keys: Vec<PublishedKey>,
}

fn ttl_ok(claims: &KeySetClaims) -> bool {
    claims
        .exp
        .checked_sub(claims.iat)
        .is_some_and(|ttl| ttl <= MAX_KEY_SET_TTL_SECS)
}

/// Mints a signed key set with the root key. Refuses (`Sign`) a key whose
/// `kid` is not `keyset-root` or claims whose audience is not
/// `vm-daemon-keys`.
pub fn mint_key_set(root: &SigningKey, claims: &KeySetClaims) -> Result<String, MintError> {
    if root.kid != KEY_SET_ROOT_KID || claims.aud != AUDIENCE_KEY_SET {
        return Err(MintError::Sign);
    }
    if !ttl_ok(claims) {
        return Err(MintError::TtlTooLong);
    }
    let payload = serde_json::to_vec(claims).map_err(|_| MintError::Sign)?;
    let footer = serde_json::json!({ "kid": root.kid }).to_string();
    PublicToken::sign(
        &root.ed25519.secret,
        &payload,
        Some(footer.as_bytes()),
        None,
    )
    .map_err(|_| MintError::Sign)
}

fn root_set(root_public: &[u8; ED25519_PUBLIC_KEY_LEN]) -> Result<KeySet, TokenError> {
    let mut set = KeySet::new();
    if !set.insert(KEY_SET_ROOT_KID, root_public, 0, u64::MAX) {
        return Err(TokenError::Invalid);
    }
    Ok(set)
}

fn build_key_set(keys: &[PublishedKey]) -> Result<KeySet, TokenError> {
    let mut set = KeySet::new();
    for key in keys {
        if key.kid.is_empty() || set.keys.contains_key(&key.kid) {
            return Err(TokenError::Invalid);
        }
        let bytes = hex::decode(&key.ed25519).map_err(|_| TokenError::Invalid)?;
        if bytes.len() != ED25519_PUBLIC_KEY_LEN || !set.insert(&key.kid, &bytes, key.nbf, key.naf)
        {
            return Err(TokenError::Invalid);
        }
    }
    Ok(set)
}

/// Verifies a key set against the root public key at `now` (unix seconds)
/// and returns its claims and the key set it publishes.
///
/// Refuses `Expired` past `exp + CLOCK_SKEW_SECS`. An `iat` in the future is
/// not refused: a VM clock lags after a snapshot restore. Rollback (an older
/// `iat` than a set already accepted) is the verifier's state to judge. Any
/// malformed key refuses the whole set; an empty key list is valid.
pub fn verify_key_set(
    token: &str,
    root_public: &[u8; ED25519_PUBLIC_KEY_LEN],
    now: u64,
) -> Result<(KeySetClaims, KeySet), TokenError> {
    let payload = open_payload(token, &root_set(root_public)?, now, 0)?;
    let claims: KeySetClaims = serde_json::from_str(&payload).map_err(|_| TokenError::Invalid)?;
    if claims.aud != AUDIENCE_KEY_SET || !ttl_ok(&claims) {
        return Err(TokenError::Invalid);
    }
    if now > claims.exp.saturating_add(CLOCK_SKEW_SECS) {
        return Err(TokenError::Expired);
    }
    let keys = build_key_set(&claims.keys)?;
    Ok((claims, keys))
}
