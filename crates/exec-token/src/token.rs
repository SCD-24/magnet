//! Minting and verification.

use std::fmt;

use pasetors::token::UntrustedToken;
use pasetors::version4::PublicToken;
use pasetors::version4::V4;
use pasetors::Public;

use crate::claims::{Claims, AUDIENCE_EGRESS_PROXY, MAX_TOKEN_TTL_SECS};
use crate::keys::{KeySet, SigningKey};

/// Allowed clock skew in seconds when checking `exp`.
pub const CLOCK_SKEW_SECS: u64 = 5;

/// Reason code for malformed or unverifiable tokens.
const REASON_INVALID: &str = "token_invalid";
/// Reason code for expired tokens.
const REASON_EXPIRED: &str = "token_expired";

/// Verification failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenError {
    /// Bad structure, kid, window, signature or audience.
    Invalid,
    /// Expired beyond the allowed skew.
    Expired,
}

impl TokenError {
    /// The proxy 403 reason code.
    #[must_use]
    pub fn reason_code(&self) -> &'static str {
        match self {
            Self::Invalid => REASON_INVALID,
            Self::Expired => REASON_EXPIRED,
        }
    }
}

impl fmt::Display for TokenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.reason_code())
    }
}

impl std::error::Error for TokenError {}

/// Minting failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MintError {
    /// `exp - iat` exceeds the maximum lifetime (or exp < iat).
    TtlTooLong,
    /// Serialization or signing failed.
    Sign,
}

impl fmt::Display for MintError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TtlTooLong => f.write_str("token lifetime exceeds maximum"),
            Self::Sign => f.write_str("token signing failed"),
        }
    }
}

impl std::error::Error for MintError {}

/// Mints a PASETO `v4.public` token with the `kid` in the footer.
pub fn mint(key: &SigningKey, claims: &Claims) -> Result<String, MintError> {
    let ttl = claims
        .exp
        .checked_sub(claims.iat)
        .ok_or(MintError::TtlTooLong)?;
    if ttl > MAX_TOKEN_TTL_SECS {
        return Err(MintError::TtlTooLong);
    }
    let payload = serde_json::to_vec(claims).map_err(|_| MintError::Sign)?;
    let footer = serde_json::json!({ "kid": key.kid }).to_string();
    PublicToken::sign(&key.ed25519.secret, &payload, Some(footer.as_bytes()), None)
        .map_err(|_| MintError::Sign)
}

fn kid_from_footer(footer: &[u8]) -> Result<String, TokenError> {
    let value: serde_json::Value =
        serde_json::from_slice(footer).map_err(|_| TokenError::Invalid)?;
    value["kid"]
        .as_str()
        .map(str::to_string)
        .ok_or(TokenError::Invalid)
}

/// Checks structure, `kid`, key window (widened by `leeway`) and signature,
/// and returns the signed payload. Shared by `verify` and `verify_action`.
pub(crate) fn open_payload(
    token: &str,
    keys: &KeySet,
    now: u64,
    leeway: u64,
) -> Result<String, TokenError> {
    let untrusted =
        UntrustedToken::<Public, V4>::try_from(token).map_err(|_| TokenError::Invalid)?;
    let footer = untrusted.untrusted_footer().to_vec();
    let entry = keys
        .keys
        .get(&kid_from_footer(&footer)?)
        .ok_or(TokenError::Invalid)?;
    if now.saturating_add(leeway) < entry.not_before || now > entry.not_after.saturating_add(leeway)
    {
        return Err(TokenError::Invalid);
    }
    let trusted = PublicToken::verify(&entry.key, &untrusted, Some(&footer), None)
        .map_err(|_| TokenError::Invalid)?;
    Ok(trusted.payload().to_string())
}

/// Verifies a token against the key set at `now` (unix seconds).
pub fn verify(token: &str, keys: &KeySet, now: u64) -> Result<Claims, TokenError> {
    let payload = open_payload(token, keys, now, 0)?;
    let claims: Claims = serde_json::from_str(&payload).map_err(|_| TokenError::Invalid)?;
    if claims.aud != AUDIENCE_EGRESS_PROXY {
        return Err(TokenError::Invalid);
    }
    if claims.iat > now.saturating_add(CLOCK_SKEW_SECS) {
        return Err(TokenError::Invalid);
    }
    match claims.exp.checked_sub(claims.iat) {
        Some(ttl) if ttl <= MAX_TOKEN_TTL_SECS => {}
        _ => return Err(TokenError::Invalid),
    }
    if now > claims.exp.saturating_add(CLOCK_SKEW_SECS) {
        return Err(TokenError::Expired);
    }
    Ok(claims)
}
