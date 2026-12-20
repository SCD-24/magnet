use pasetors::version4::PublicToken;
use serde::{Deserialize, Serialize};

use crate::keys::{KeySet, SigningKey};
use crate::token::{open_payload, MintError, TokenError, CLOCK_SKEW_SECS};

pub const AUDIENCE_DESKTOP_CONTROL: &str = "vm-daemon-control";

pub const MAX_CONTROL_TOKEN_TTL_SECS: u64 = 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlClaims {
    pub jti: String,
    pub iss: String,
    pub aud: String,
    pub sub: String,
    pub uid: String,
    pub iat: u64,
    pub exp: u64,
}

fn ttl_ok(claims: &ControlClaims) -> bool {
    claims
        .exp
        .checked_sub(claims.iat)
        .is_some_and(|ttl| ttl <= MAX_CONTROL_TOKEN_TTL_SECS)
}

pub fn mint_control(key: &SigningKey, claims: &ControlClaims) -> Result<String, MintError> {
    if !ttl_ok(claims) {
        return Err(MintError::TtlTooLong);
    }
    let payload = serde_json::to_vec(claims).map_err(|_| MintError::Sign)?;
    let footer = serde_json::json!({ "kid": key.kid }).to_string();
    PublicToken::sign(&key.ed25519.secret, &payload, Some(footer.as_bytes()), None)
        .map_err(|_| MintError::Sign)
}

pub fn verify_control(token: &str, keys: &KeySet, now: u64) -> Result<ControlClaims, TokenError> {
    let payload = open_payload(token, keys, now, 0)?;
    let claims: ControlClaims = serde_json::from_str(&payload).map_err(|_| TokenError::Invalid)?;
    if claims.aud != AUDIENCE_DESKTOP_CONTROL || !ttl_ok(&claims) {
        return Err(TokenError::Invalid);
    }
    if now > claims.exp.saturating_add(CLOCK_SKEW_SECS) {
        return Err(TokenError::Expired);
    }
    Ok(claims)
}
