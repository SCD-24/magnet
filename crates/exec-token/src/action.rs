//! Action tokens: PASETO `v4.public` tokens minted by policy-guard for an
//! ALLOW of a runtime-executed tool and verified by the computer runtime and
//! the VM daemon.

use pasetors::version4::PublicToken;
use serde::{Deserialize, Serialize};

use crate::keys::{KeySet, SigningKey};
use crate::token::{open_payload, MintError, TokenError};

/// The audience of action tokens.
pub const AUDIENCE_AGENT_COMPUTER: &str = "agent-computer";

/// Maximum action token lifetime (`exp - iat`) in seconds.
pub const MAX_ACTION_TOKEN_TTL_SECS: u64 = 300;

/// Claims of an action token. The Action Hash (`ah`) binds destination,
/// credential handle and arguments.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionClaims {
    /// Unique token id.
    pub jti: String,
    /// Issuer.
    pub iss: String,
    /// Audience, `agent-computer`.
    pub aud: String,
    /// Agent id.
    pub sub: String,
    /// User id.
    pub uid: String,
    /// Task id.
    pub tid: String,
    /// Request id.
    pub rid: String,
    /// Decision id.
    pub did: String,
    /// Tool reference.
    pub tool: String,
    /// Hex Action Hash.
    pub ah: String,
    /// Issued at, unix seconds.
    pub iat: u64,
    /// Expiry, unix seconds.
    pub exp: u64,
    /// True when no user attends the task (`hard::unattended`'s fact). Absent in a token minted
    /// before this field existed, which is attended; an attended token does not carry it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub una: bool,
}

fn ttl_ok(claims: &ActionClaims) -> bool {
    claims
        .exp
        .checked_sub(claims.iat)
        .is_some_and(|ttl| ttl <= MAX_ACTION_TOKEN_TTL_SECS)
}

/// Mints a PASETO `v4.public` action token with the `kid` in the footer.
pub fn mint_action(key: &SigningKey, claims: &ActionClaims) -> Result<String, MintError> {
    if !ttl_ok(claims) {
        return Err(MintError::TtlTooLong);
    }
    let payload = serde_json::to_vec(claims).map_err(|_| MintError::Sign)?;
    let footer = serde_json::json!({ "kid": key.kid }).to_string();
    PublicToken::sign(&key.ed25519.secret, &payload, Some(footer.as_bytes()), None)
        .map_err(|_| MintError::Sign)
}

/// Verifies an action token's signature, key window (widened by `leeway`),
/// audience and lifetime. It does not judge `exp` or `iat` against `now`:
/// callers decide freshness.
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
