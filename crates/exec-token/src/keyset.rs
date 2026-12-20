use pasetors::version4::PublicToken;
use serde::{Deserialize, Serialize};

use crate::keys::{KeySet, SigningKey, ED25519_PUBLIC_KEY_LEN};
use crate::token::{open_payload, MintError, TokenError, CLOCK_SKEW_SECS};

pub const AUDIENCE_KEY_SET: &str = "vm-daemon-keys";

pub const KEY_SET_ROOT_KID: &str = "keyset-root";

pub const MAX_KEY_SET_TTL_SECS: u64 = 3600;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishedKey {
    pub kid: String,
    pub ed25519: String,
    pub nbf: u64,
    pub naf: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeySetClaims {
    pub iss: String,
    pub aud: String,
    pub iat: u64,
    pub exp: u64,
    pub keys: Vec<PublishedKey>,
}

fn ttl_ok(claims: &KeySetClaims) -> bool {
    claims
        .exp
        .checked_sub(claims.iat)
        .is_some_and(|ttl| ttl <= MAX_KEY_SET_TTL_SECS)
}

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
