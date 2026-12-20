use pasetors::version4::PublicToken;
use serde::{Deserialize, Serialize};

use crate::keys::{KeySet, SigningKey};
use crate::token::{open_payload, MintError, TokenError};

pub const AUDIENCE_AGENT_COMPUTER: &str = "agent-computer";

pub const MAX_ACTION_TOKEN_TTL_SECS: u64 = 300;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionClaims {
    pub jti: String,
    pub iss: String,
    pub aud: String,
    pub sub: String,
    pub uid: String,
    pub tid: String,
    pub rid: String,
    pub did: String,
    pub tool: String,
    pub ah: String,
    pub iat: u64,
    pub exp: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub una: bool,
}

fn ttl_ok(claims: &ActionClaims) -> bool {
    claims
        .exp
        .checked_sub(claims.iat)
        .is_some_and(|ttl| ttl <= MAX_ACTION_TOKEN_TTL_SECS)
}

pub fn mint_action(key: &SigningKey, claims: &ActionClaims) -> Result<String, MintError> {
    if !ttl_ok(claims) {
        return Err(MintError::TtlTooLong);
    }
    let payload = serde_json::to_vec(claims).map_err(|_| MintError::Sign)?;
    let footer = serde_json::json!({ "kid": key.kid }).to_string();
    PublicToken::sign(&key.ed25519.secret, &payload, Some(footer.as_bytes()), None)
        .map_err(|_| MintError::Sign)
}

pub fn verify_action(
    token: &str,
    keys: &KeySet,
    now: u64,
    leeway: u64,
) -> Result<ActionClaims, TokenError> {
    let payload = open_payload(token, keys, now, leeway)?;
    let claims: ActionClaims = serde_json::from_str(&payload).map_err(|_| TokenError::Invalid)?;
    if claims.aud != AUDIENCE_AGENT_COMPUTER || !ttl_ok(&claims) {
        return Err(TokenError::Invalid);
    }
    Ok(claims)
}
