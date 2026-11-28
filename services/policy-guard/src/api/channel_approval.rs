//! `DecideChannelApproval`: decisions relayed by the channel gateway by approval code.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use guard_proto::guard::v1::{DecideApprovalResponse, DecideChannelApprovalRequest};
use rand::rand_core::UnwrapErr;
use rand::rngs::SysRng;
use rand::Rng;
use tonic::Status;

use super::approval::{approved_actor, record_strict, signal, sweep, Actor};
use super::approval_scope::{card_needs_grant, settle_card_from_channel};
use super::convert::{is_user_id, store_err};
use super::Deps;
use crate::store::ApprovalDetail;

/// Crockford base32 alphabet.
const CODE_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// Length of a channel approval code.
const CODE_LEN: usize = 6;
/// Failed code attempts allowed per user within the window.
const MAX_FAILED_ATTEMPTS: usize = 5;
/// Length of the failed-attempt window.
const ATTEMPT_WINDOW: Duration = Duration::from_secs(600);

/// A fresh random approval code.
pub(super) fn new_channel_code() -> String {
    let mut bytes = [0u8; CODE_LEN];
    UnwrapErr(SysRng).fill_bytes(&mut bytes);
    bytes
        .iter()
        .map(|b| char::from(CODE_ALPHABET[usize::from(b & 31)]))
        .collect()
}

/// Constant-time equality (length is not secret).
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Channel {
    Slack,
    Teams,
    Email,
    Sms,
}

impl Channel {
    fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "slack" => Some(Self::Slack),
            "teams" => Some(Self::Teams),
            "email" => Some(Self::Email),
            "sms" => Some(Self::Sms),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Slack => "slack",
            Self::Teams => "teams",
            Self::Email => "email",
            Self::Sms => "sms",
        }
    }
}

/// True when `channel` may approve an action of risk class `risk` (rejects are always fine).
fn approve_allowed(channel: Channel, risk: &str) -> bool {
    match channel {
        Channel::Slack | Channel::Teams => matches!(risk, "read" | "write_reversible"),
        Channel::Email | Channel::Sms => risk == "read",
    }
}

/// In-memory limiter of failed code attempts per user.
#[derive(Default)]
pub struct AttemptLimiter {
    failures: Mutex<HashMap<String, Vec<Instant>>>,
}

impl AttemptLimiter {
    fn live(t: Instant, now: Instant) -> bool {
        now.saturating_duration_since(t) < ATTEMPT_WINDOW
    }

    /// True when `user` used up their attempts (never inserts an entry).
    pub fn is_blocked(&self, user: &str, now: Instant) -> bool {
        let map = self
            .failures
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        map.get(user).is_some_and(|v| {
            v.iter().filter(|t| Self::live(**t, now)).count() >= MAX_FAILED_ATTEMPTS
        })
    }

    /// Atomically checks the limit and reserves an attempt; false when blocked.
    pub fn reserve(&self, user: &str, now: Instant) -> bool {
        let mut map = self
            .failures
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        map.retain(|_, v| {
            v.retain(|t| Self::live(*t, now));
            !v.is_empty()
        });
        let v = map.entry(user.to_string()).or_default();
        if v.len() >= MAX_FAILED_ATTEMPTS {
            return false;
        }
        v.push(now);
        true
    }

    /// Releases one reserved attempt after a successful code match.
    pub fn refund(&self, user: &str) {
        let mut map = self
            .failures
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(v) = map.get_mut(user) {
            v.pop();
            if v.is_empty() {
                map.remove(user);
            }
        }
    }
}

fn not_pending() -> Status {
    Status::failed_precondition("approval_not_pending")
}

fn not_found() -> Status {
    Status::not_found("approval_not_found")
}

/// Rejects a request user id that is not a ULID or is the system user id (before any DB access).
fn check_user_id(user_id: &str) -> Result<(), Status> {
    if is_user_id(user_id) {
        Ok(())
    } else {
        Err(Status::invalid_argument("user_id_must_be_ulid"))
    }
}

/// Records the decision; approving a card the proxy raised also writes its run grant.
async fn record_decision(
    d: &Deps,
    actor: &Actor,
    ap: &ApprovalDetail,
    approve: bool,
    channel: Channel,
) -> Result<(), Status> {
    if approve && card_needs_grant(d, ap) {
        return settle_card_from_channel(d, actor, ap, channel.name()).await;
    }
    record_strict(d, actor, ap, (approve, Some(channel.name()))).await
}

/// Records a channel decision on the approval identified by its code and signals the workflow.
pub async fn decide(
    d: &Deps,
    limiter: &AttemptLimiter,
    req: DecideChannelApprovalRequest,
) -> Result<DecideApprovalResponse, Status> {
    check_user_id(&req.user_id)?;
    let channel = Channel::parse(&req.channel_kind)
        .ok_or_else(|| Status::invalid_argument("channel_kind_invalid"))?;
    // Before the attempt is counted or any approval is read, so a refusal changes nothing.
    let actor = approved_actor(d, &req.user_id).await.inspect_err(|s| {
        tracing::warn!(
            user_id = %req.user_id, channel = channel.name(), reason = s.message(),
            "channel approval refused"
        );
    })?;
    if !limiter.reserve(&req.user_id, Instant::now()) {
        return Err(Status::resource_exhausted("too_many_attempts"));
    }
    let code = req.approval_code.trim().to_ascii_uppercase();
    let rows = d
        .store
        .channel_codes(&req.user_id)
        .await
        .map_err(|e| store_err(&e))?;
    // Compare every row (no early exit) so timing does not reveal which code matched.
    let mut hits = Vec::new();
    for r in &rows {
        let matched = ct_eq(r.code.as_bytes(), code.as_bytes());
        let id_ok = req.approval_id.as_deref().is_none_or(|a| a == r.id);
        if matched && id_ok {
            hits.push(r.id.clone());
        }
    }
    if hits.len() > 1 {
        return Err(Status::failed_precondition("ambiguous_code"));
    }
    let id = hits.pop().ok_or_else(not_found)?;
    let ap = d
        .store
        .get_approval(&req.user_id, &id)
        .await
        .map_err(|e| store_err(&e))?
        .ok_or_else(not_found)?;
    if let Some(h) = req.action_hash.as_deref() {
        if !hex::encode(&ap.action_hash).eq_ignore_ascii_case(h.trim()) {
            return Err(Status::failed_precondition("action_hash_mismatch"));
        }
    }
    if ap.status != "pending" || ap.expired {
        sweep(d, &actor, &ap).await;
        return Err(not_pending());
    }
    if req.approve && !approve_allowed(channel, &ap.risk_class) {
        return Err(Status::permission_denied("channel_risk_too_high"));
    }
    record_decision(d, &actor, &ap, req.approve, channel).await?;
    limiter.refund(&req.user_id);
    signal(d, &actor, &ap, req.approve).await;
    Ok(DecideApprovalResponse {
        approval_id: ap.id,
        approved: req.approve,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn q4_system_user_id_is_invalid_argument_before_any_store_access() {
        let s = check_user_id(super::super::convert::SYSTEM_USER_ID).unwrap_err();
        assert_eq!(s.code(), tonic::Code::InvalidArgument);
        assert_eq!(s.message(), "user_id_must_be_ulid");
        assert!(check_user_id("01ARZ3NDEKTSV4RRFFQ69G5FAV").is_ok());
    }

    #[test]
    fn codes_are_six_crockford_chars() {
        for _ in 0..50 {
            let c = new_channel_code();
            assert_eq!(c.len(), CODE_LEN);
            assert!(c.bytes().all(|b| CODE_ALPHABET.contains(&b)));
        }
    }

    #[test]
    fn constant_time_compare() {
        assert!(ct_eq(b"ABC123", b"ABC123"));
        assert!(!ct_eq(b"ABC123", b"ABC124"));
        assert!(!ct_eq(b"ABC", b"ABC123"));
    }

    #[test]
    fn ceilings() {
        for c in [Channel::Slack, Channel::Teams] {
            assert!(approve_allowed(c, "read"));
            assert!(approve_allowed(c, "write_reversible"));
            assert!(!approve_allowed(c, "write_irreversible"));
            assert!(!approve_allowed(c, "spend"));
        }
        for c in [Channel::Email, Channel::Sms] {
            assert!(approve_allowed(c, "read"));
            assert!(!approve_allowed(c, "write_reversible"));
            assert!(!approve_allowed(c, "spend"));
        }
        assert_eq!(Channel::parse(" SMS "), Some(Channel::Sms));
        assert_eq!(Channel::parse("fax"), None);
    }

    #[test]
    fn limiter_blocks_after_five_and_recovers() {
        let l = AttemptLimiter::default();
        let t0 = Instant::now();
        for _ in 0..5 {
            assert!(l.reserve("u", t0));
        }
        assert!(!l.reserve("u", t0));
        assert!(l.is_blocked("u", t0));
        assert!(!l.is_blocked("other", t0));
        assert!(!l.is_blocked("u", t0 + ATTEMPT_WINDOW));
        assert!(l.reserve("u", t0 + ATTEMPT_WINDOW));
        assert_eq!(l.failures.lock().unwrap().len(), 1);
    }

    #[test]
    fn refund_releases_and_checks_do_not_insert() {
        let l = AttemptLimiter::default();
        let t0 = Instant::now();
        assert!(!l.is_blocked("ghost", t0));
        assert!(l.failures.lock().unwrap().is_empty());
        assert!(l.reserve("u", t0));
        l.refund("u");
        assert!(l.failures.lock().unwrap().is_empty());
    }
}
