use action_hash::{action_hash_value, HashInput, KIND_TOOL_CALL};
use exec_token::{body_hash, verify_action, ActionClaims, KeySet};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    Missing,
    Invalid,
    Mismatch,
}

impl Refusal {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "token_missing",
            Self::Invalid => "token_invalid",
            Self::Mismatch => "token_mismatch",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Bound<'a> {
    pub agent_id: &'a str,
    pub tool_ref: &'a str,
    pub destination: &'a str,
    pub credential_handle: &'a str,
    pub arguments: &'a Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verified {
    pub claims: ActionClaims,
    pub expired: bool,
}

impl Verified {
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
