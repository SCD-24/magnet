//! Control tokens: PASETO `v4.public` tokens minted by policy-guard after a
//! user's explicit take-over and verified by the VM daemon, which lets viewer
//! input through on a desktop stream only while it holds a valid one.

use pasetors::version4::PublicToken;
use serde::{Deserialize, Serialize};

use crate::keys::{KeySet, SigningKey};
use crate::token::{open_payload, MintError, TokenError, CLOCK_SKEW_SECS};

/// The audience of control tokens.
pub const AUDIENCE_DESKTOP_CONTROL: &str = "vm-daemon-control";

/// Maximum control token lifetime (`exp - iat`) in seconds.
pub const MAX_CONTROL_TOKEN_TTL_SECS: u64 = 60;

/// Claims of a control token. Unknown claims are refused so that no other
/// token type can pass as one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlClaims {
    /// Unique token id.
    pub jti: String,
    /// Issuer.
    pub iss: String,
    /// Audience, `vm-daemon-control`.
    pub aud: String,
    /// Agent id.
    pub sub: String,
    /// User id, for audit only.
    pub uid: String,
    /// Issued at, unix seconds.
    pub iat: u64,
    /// Expiry, unix seconds.
    pub exp: u64,
}

fn ttl_ok(claims: &ControlClaims) -> bool {
    claims
        .exp
        .checked_sub(claims.iat)
        .is_some_and(|ttl| ttl <= MAX_CONTROL_TOKEN_TTL_SECS)
}

/// Mints a PASETO `v4.public` control token with the `kid` in the footer.
pub fn mint_control(key: &SigningKey, claims: &ControlClaims) -> Result<String, MintError> {
    if !ttl_ok(claims) {
        return Err(MintError::TtlTooLong);
    }
    let payload = serde_json::to_vec(claims).map_err(|_| MintError::Sign)?;
    let footer = serde_json::json!({ "kid": key.kid }).to_string();
    PublicToken::sign(&key.ed25519.secret, &payload, Some(footer.as_bytes()), None)
        .map_err(|_| MintError::Sign)
}

/// Verifies a control token's signature, key window, audience and lifetime
/// at `now` (unix seconds). Refuses `Expired` past `exp + CLOCK_SKEW_SECS`.
/// An `iat` in the future is not refused: a VM clock lags after a snapshot
/// restore.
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
