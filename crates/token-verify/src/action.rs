//! Verification of a Policy Guard action token against the request it arrives with. The Action
//! Hash is recomputed from the request's own fields and canonical arguments; the token only
//! supplies the user and task it was minted for, which the caller checks with
//! [`Verified::matches_request`].

use action_hash::{action_hash_value, HashInput, KIND_TOOL_CALL};
use exec_token::{body_hash, verify_action, ActionClaims, KeySet};
use serde_json::Value;

/// Why a token was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// No token was sent.
    Missing,
    /// The token does not parse, is not signed by a known key in its window, or is not an
    /// action token.
    Invalid,
    /// The token is valid but was minted for another action.
    Mismatch,
}

impl Refusal {
    /// The refusal code carried in the error status.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "token_missing",
            Self::Invalid => "token_invalid",
            Self::Mismatch => "token_mismatch",
        }
    }
}

/// The fields of the request the token must be bound to.
#[derive(Debug, Clone, Copy)]
pub struct Bound<'a> {
    /// Proposing agent.
    pub agent_id: &'a str,
    /// Tool reference.
    pub tool_ref: &'a str,
    /// Destination.
    pub destination: &'a str,
    /// Credential handle.
    pub credential_handle: &'a str,
    /// Canonical arguments.
    pub arguments: &'a Value,
}

/// A token that passed [`verify`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verified {
    /// The token's claims.
    pub claims: ActionClaims,
    /// `now` is past `exp` plus the leeway. The caller decides what an expired token may do.
    pub expired: bool,
}

impl Verified {
    /// True when the token was minted for this user, task, request and decision.
    #[must_use]
    pub fn matches_request(
        &self,
        user_id: &str,
        task_id: &str,
        request_id: &str,
        decision_id: &str,
    ) -> bool {
        let c = &self.claims;
        c.uid == user_id && c.tid == task_id && c.rid == request_id && c.did == decision_id
    }
}

fn bound_hash(claims: &ActionClaims, bound: &Bound<'_>) -> String {
    let input = HashInput {
        user_id: &claims.uid,
        agent_id: &claims.sub,
        task_id: &claims.tid,
        kind: KIND_TOOL_CALL,
        tool_ref: bound.tool_ref,
        destination: bound.destination,
        credential_handle: bound.credential_handle,
    };
    hex::encode(action_hash_value(&input, bound.arguments))
}

fn is_bound(claims: &ActionClaims, bound: &Bound<'_>) -> bool {
    claims.sub == bound.agent_id
        && claims.tool == bound.tool_ref
        && bound_hash(claims, bound) == claims.ah
}

fn refuse(reason: Refusal, jti: Option<&str>) -> Refusal {
    let jti_hash = jti.map(|j| body_hash(j.as_bytes()));
    tracing::warn!(
        reason = reason.as_str(),
        jti_hash = jti_hash.as_deref(),
        "action token refused"
    );
    reason
}

/// Verifies `token` against `keys` and binds it to `bound`. `leeway` widens the key window and
/// the expiry; an expired token is returned with `expired` set rather than refused.
pub fn verify(
    token: &str,
    keys: &KeySet,
    bound: &Bound<'_>,
    now: u64,
    leeway: u64,
) -> Result<Verified, Refusal> {
    if token.is_empty() {
        return Err(refuse(Refusal::Missing, None));
    }
    let claims =
        verify_action(token, keys, now, leeway).map_err(|_| refuse(Refusal::Invalid, None))?;
    if !is_bound(&claims, bound) {
        return Err(refuse(Refusal::Mismatch, Some(&claims.jti)));
    }
    let expired = now > claims.exp.saturating_add(leeway);
    Ok(Verified { claims, expired })
}
