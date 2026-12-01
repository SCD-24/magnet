//! Authorization of each `AgentInput` by the Policy Guard's action token: the token must be signed
//! by a trusted key, bound to exactly this input, fresh, and unused.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::collections::HashMap;
use std::sync::Mutex;

use action_hash::canonical_arguments;
use exec_token::{body_hash, KeySet};
use guard_proto::vmdaemon::v1::AgentInputRequest;
use token_verify::action::{verify, Bound};
use token_verify::input::input_of;
use tonic::Status;

/// Grace past a token's `exp` (and around its key's window): the agent-worker action deadline,
/// which covers waking the VM before the input is sent.
pub const DAEMON_EXPIRY_GRACE_SECS: u64 = 420;

/// What [`Ledger::mark_once`] found for a decision.
#[derive(Debug, PartialEq, Eq)]
pub enum Mark {
    /// Not used before: now marked used.
    Fresh,
    /// Already used.
    Used,
    /// Its `until` is before the highest time the ledger has seen: refused without a lookup.
    Expired,
}

/// Decisions already executed, each kept until its token can no longer be accepted.
///
/// The guest clock can step back (`SetClock`), so pruning on the current time alone would forget
/// a decision whose token verifies again after the step. The ledger therefore keeps `high`, the
/// highest time it has seen, prunes only entries whose `until` is below `high`, and refuses any
/// decision whose `until` is below `high`. Correct because `high` never decreases: an entry that
/// is gone was pruned with `until < high`, so a later request for it is refused by the same test;
/// an entry with `until >= high` was never pruned, so the lookup finds it. A step back thus never
/// reopens a used token, and a step forward still expires one.
#[derive(Default)]
pub struct Ledger {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    used: HashMap<String, u64>,
    high: u64,
}

impl Ledger {
    /// Creates an empty ledger.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Marks decision `did` used until `until` at `now`, unless it already was or `until` is
    /// before the highest time seen. Drops entries whose `until` is before that time.
    ///
    /// # Panics
    /// Panics if the lock is poisoned.
    pub fn mark_once(&self, did: &str, until: u64, now: u64) -> Mark {
        let mut state = self.state.lock().expect("ledger lock");
        let high = state.high.max(now);
        state.high = high;
        state.used.retain(|_, kept| *kept >= high);
        if until < high {
            return Mark::Expired;
        }
        if state.used.contains_key(did) {
            return Mark::Used;
        }
        state.used.insert(did.to_string(), until);
        Mark::Fresh
    }
}

fn refuse(reason: &'static str, jti: Option<&str>) -> Status {
    if let Some(jti) = jti {
        let jti_hash = body_hash(jti.as_bytes());
        tracing::warn!(reason, jti_hash, "agent input refused");
    } else {
        tracing::warn!(reason, "agent input refused");
    }
    Status::failed_precondition(reason)
}

/// Authorizes `r` at `now` against the trusted `keys`, and marks its decision used. Every refusal
/// is `FAILED_PRECONDITION` with the reason as message. Returns whether the token says no user
/// attends the task (`una`, set by the Guard): the daemon fences an unattended `exec` from X.
pub fn authorize(
    keys: &KeySet,
    ledger: &Ledger,
    r: &AgentInputRequest,
    now: u64,
) -> Result<bool, Status> {
    if keys.is_empty() {
        return Err(refuse("token_invalid", None));
    }
    if r.execution_token.is_empty() {
        return Err(refuse("token_missing", None));
    }
    let arguments =
        canonical_arguments(&r.arguments).map_err(|_| refuse("token_mismatch", None))?;
    let bound = Bound {
        agent_id: &r.agent_id,
        tool_ref: &r.tool_ref,
        destination: &r.destination,
        credential_handle: &r.credential_handle,
        arguments: &arguments,
    };
    let verified = verify(
        &r.execution_token,
        keys,
        &bound,
        now,
        DAEMON_EXPIRY_GRACE_SECS,
    )
    .map_err(|e| Status::failed_precondition(e.as_str()))?;
    let claims = &verified.claims;
    if verified.expired {
        return Err(refuse("token_expired", Some(&claims.jti)));
    }
    let matches = input_of(&r.tool_ref, &arguments)
        .is_some_and(|input| input.kind == r.kind && input.args == r.args);
    if !matches {
        return Err(refuse("token_mismatch", Some(&claims.jti)));
    }
    let until = claims.exp.saturating_add(DAEMON_EXPIRY_GRACE_SECS);
    match ledger.mark_once(&claims.did, until, now) {
        Mark::Fresh => Ok(claims.una),
        Mark::Used => Err(refuse("token_replayed", Some(&claims.jti))),
        Mark::Expired => Err(refuse("token_expired", Some(&claims.jti))),
    }
}

#[cfg(test)]
mod tests {
    use action_hash::{action_hash_value, HashInput, KIND_TOOL_CALL};
    use exec_token::{mint_action, ActionClaims, SigningKey, AUDIENCE_AGENT_COMPUTER};
    use serde_json::json;

    use super::*;

    const NOW: u64 = 1_000_000;
    const ARGS: &[u8] = br#"{"button":"1"}"#;

    fn claims() -> ActionClaims {
        let input = HashInput {
            user_id: "user",
            agent_id: "agent",
            task_id: "task",
            kind: KIND_TOOL_CALL,
            tool_ref: "computer@1:click",
            destination: "desktop",
            credential_handle: "",
        };
        ActionClaims {
            jti: "j1".into(),
            iss: "policy-guard".into(),
            aud: AUDIENCE_AGENT_COMPUTER.into(),
            sub: "agent".into(),
            uid: "user".into(),
            tid: "task".into(),
            rid: "req".into(),
            did: "dec".into(),
            tool: "computer@1:click".into(),
            ah: hex::encode(action_hash_value(&input, &json!({ "button": "1" }))),
            iat: NOW,
            exp: NOW + 120,
            una: false,
        }
    }

    fn guard() -> (SigningKey, KeySet) {
        let key = SigningKey::generate("g1");
        let mut keys = KeySet::new();
        assert!(keys.insert(&key.kid, &key.public_key_bytes(), 0, NOW + 3600));
        (key, keys)
    }

    fn request(token: String) -> AgentInputRequest {
        AgentInputRequest {
            agent_id: "agent".into(),
            display: 1,
            kind: "click".into(),
            args: vec!["1".into()],
            execution_token: token,
            tool_ref: "computer@1:click".into(),
            arguments: ARGS.to_vec(),
            destination: "desktop".into(),
            credential_handle: String::new(),
        }
    }

    fn reason(keys: &KeySet, r: &AgentInputRequest, now: u64) -> String {
        let status = authorize(keys, &Ledger::new(), r, now).unwrap_err();
        assert_eq!(status.code(), tonic::Code::FailedPrecondition);
        status.message().to_string()
    }

    #[test]
    fn a_valid_input_passes_once_then_is_a_replay() {
        let (key, keys) = guard();
        let ledger = Ledger::new();
        let r = request(mint_action(&key, &claims()).unwrap());
        assert!(authorize(&keys, &ledger, &r, NOW).is_ok());
        let again = authorize(&keys, &ledger, &r, NOW + 1).unwrap_err();
        assert_eq!(again.message(), "token_replayed");
        let other = mint_action(
            &key,
            &ActionClaims {
                jti: "j2".into(),
                ..claims()
            },
        )
        .unwrap();
        let replay = authorize(&keys, &ledger, &request(other), NOW + 1).unwrap_err();
        assert_eq!(replay.message(), "token_replayed");
    }

    #[test]
    fn authorize_reports_whether_the_guard_marked_the_task_unattended() {
        let (key, keys) = guard();
        let attended = request(mint_action(&key, &claims()).unwrap());
        assert!(!authorize(&keys, &Ledger::new(), &attended, NOW).unwrap());
        let marked = ActionClaims {
            una: true,
            ..claims()
        };
        let unattended = request(mint_action(&key, &marked).unwrap());
        assert!(authorize(&keys, &Ledger::new(), &unattended, NOW).unwrap());
    }

    #[test]
    fn a_missing_or_unknown_key_token_is_refused() {
        let (_key, keys) = guard();
        assert_eq!(reason(&keys, &request(String::new()), NOW), "token_missing");
        let stranger = SigningKey::generate("g1");
        let r = request(mint_action(&stranger, &claims()).unwrap());
        assert_eq!(reason(&keys, &r, NOW), "token_invalid");
        let r = request("v4.public.junk".into());
        assert_eq!(reason(&keys, &r, NOW), "token_invalid");
    }

    #[test]
    fn without_trusted_keys_every_input_is_refused() {
        let (key, _keys) = guard();
        let r = request(mint_action(&key, &claims()).unwrap());
        assert_eq!(reason(&KeySet::new(), &r, NOW), "token_invalid");
        assert_eq!(
            reason(&KeySet::new(), &request(String::new()), NOW),
            "token_invalid"
        );
    }

    #[test]
    fn a_token_for_another_agent_or_arguments_is_a_mismatch() {
        let (key, keys) = guard();
        let token = mint_action(&key, &claims()).unwrap();
        let mut r = request(token.clone());
        r.agent_id = "other".into();
        assert_eq!(reason(&keys, &r, NOW), "token_mismatch");
        let mut r = request(token.clone());
        r.arguments = br#"{"button":"3"}"#.to_vec();
        assert_eq!(reason(&keys, &r, NOW), "token_mismatch");
        let mut r = request(token.clone());
        r.arguments = br#"{ "button": "1" }"#.to_vec();
        assert_eq!(reason(&keys, &r, NOW), "token_mismatch");
        let mut r = request(token);
        r.destination = "elsewhere".into();
        assert_eq!(reason(&keys, &r, NOW), "token_mismatch");
    }

    #[test]
    fn kind_and_args_must_equal_the_input_of_the_tool_call() {
        let (key, keys) = guard();
        let token = mint_action(&key, &claims()).unwrap();
        let mut r = request(token.clone());
        r.kind = "type".into();
        assert_eq!(reason(&keys, &r, NOW), "token_mismatch");
        let mut r = request(token.clone());
        r.args = vec!["3".into()];
        assert_eq!(reason(&keys, &r, NOW), "token_mismatch");
        let mut r = request(token);
        r.args.push("1".into());
        assert_eq!(reason(&keys, &r, NOW), "token_mismatch");
    }

    #[test]
    fn a_token_for_a_tool_without_a_desktop_input_is_a_mismatch() {
        let (key, keys) = guard();
        let input = HashInput {
            user_id: "user",
            agent_id: "agent",
            task_id: "task",
            kind: KIND_TOOL_CALL,
            tool_ref: "computer@1:format",
            destination: "desktop",
            credential_handle: "",
        };
        let c = ActionClaims {
            tool: "computer@1:format".into(),
            ah: hex::encode(action_hash_value(&input, &json!({ "button": "1" }))),
            ..claims()
        };
        let mut r = request(mint_action(&key, &c).unwrap());
        r.tool_ref = "computer@1:format".into();
        assert_eq!(reason(&keys, &r, NOW), "token_mismatch");
    }

    #[test]
    fn expiry_allows_the_grace_and_no_more() {
        let (key, keys) = guard();
        let r = request(mint_action(&key, &claims()).unwrap());
        let last = NOW + 120 + DAEMON_EXPIRY_GRACE_SECS;
        assert!(authorize(&keys, &Ledger::new(), &r, last).is_ok());
        assert_eq!(reason(&keys, &r, last + 1), "token_expired");
    }

    /// A guest restored from a snapshot runs behind until the runtime sets its clock: a token still
    /// fresh on the stale clock is expired once the clock steps forward, also when its decision was
    /// used before the step.
    #[test]
    fn a_forward_clock_step_expires_a_token() {
        let (key, keys) = guard();
        let r = request(mint_action(&key, &claims()).unwrap());
        let forward = NOW + 120 + DAEMON_EXPIRY_GRACE_SECS + 60;
        assert_eq!(reason(&keys, &r, forward), "token_expired");
        let ledger = Ledger::new();
        assert!(authorize(&keys, &ledger, &r, NOW).is_ok());
        let stepped = authorize(&keys, &ledger, &r, forward).unwrap_err();
        assert_eq!(stepped.message(), "token_expired");
    }

    /// A guest running ahead of the host uses a token, prunes its decision from the ledger later,
    /// and then has its clock stepped back to where the token verifies again: the token stays
    /// refused, both before and after the prune.
    #[test]
    fn a_backward_clock_step_never_reopens_a_used_token() {
        let (key, keys) = guard();
        let ledger = Ledger::new();
        let r = request(mint_action(&key, &claims()).unwrap());
        let until = NOW + 120 + DAEMON_EXPIRY_GRACE_SECS;
        assert!(authorize(&keys, &ledger, &r, NOW).is_ok());
        let back = authorize(&keys, &ledger, &r, NOW - 1).unwrap_err();
        assert_eq!(back.message(), "token_replayed");
        assert_eq!(
            ledger.mark_once("other", until + 60, until + 1),
            Mark::Fresh
        );
        let pruned = authorize(&keys, &ledger, &r, until - 9).unwrap_err();
        assert_eq!(pruned.message(), "token_expired");
    }

    #[test]
    fn the_ledger_forgets_a_decision_only_after_its_until() {
        let ledger = Ledger::new();
        assert_eq!(ledger.mark_once("d", NOW + 10, NOW), Mark::Fresh);
        assert_eq!(ledger.mark_once("d", NOW + 10, NOW + 10), Mark::Used);
        assert_eq!(ledger.mark_once("d", NOW + 20, NOW + 11), Mark::Fresh);
    }
}
