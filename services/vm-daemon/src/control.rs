//! Per-stream grant of viewer input. The Policy Guard mints a control token only after the user's
//! explicit take-over; a desktop stream lets the viewer's input through only while it holds a
//! valid one for its agent (and `SetControl` says the user holds the lock).

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use exec_token::{body_hash, verify_control, KeySet, TokenError, CLOCK_SKEW_SECS};
use guard_proto::vmdaemon::v1::StreamDesktopRequest;
use tokio_stream::{Stream, StreamExt};
use tonic::Status;

use crate::desktop::is_ulid;
use crate::keys::{unix_now, TrustedKeys};

/// Logs a refused control token: never the token, only a hash of its `jti` once it is known.
fn refuse(reason: &'static str, jti: Option<&str>) -> &'static str {
    if let Some(jti) = jti {
        let jti_hash = body_hash(jti.as_bytes());
        tracing::warn!(reason, jti_hash, "control token refused");
    } else {
        tracing::warn!(reason, "control token refused");
    }
    reason
}

/// The control tokens one desktop stream has accepted, for one agent.
pub struct StreamGrant {
    agent_id: String,
    until: AtomicU64,
}

impl StreamGrant {
    /// A grant for `agent_id`'s stream that allows nothing yet.
    #[must_use]
    pub fn new(agent_id: &str) -> Self {
        Self {
            agent_id: agent_id.to_string(),
            until: AtomicU64::new(0),
        }
    }

    /// Accepts a control token at `now` (unix seconds): it must verify against `keys` and name
    /// this stream's agent. The grant then lasts until the latest `exp` accepted, so an older
    /// token never shortens it. A refusal keeps the grant as it was and returns its log reason.
    pub fn accept(&self, keys: &KeySet, token: &str, now: u64) -> Result<(), &'static str> {
        if keys.is_empty() {
            return Err(refuse("control_token_invalid", None));
        }
        let claims = verify_control(token, keys, now).map_err(|e| match e {
            TokenError::Invalid => refuse("control_token_invalid", None),
            TokenError::Expired => refuse("control_token_expired", None),
        })?;
        let named = is_ulid(&claims.sub.to_ascii_uppercase())
            && claims.sub.eq_ignore_ascii_case(&self.agent_id);
        if !named {
            return Err(refuse("control_token_mismatch", Some(&claims.jti)));
        }
        self.until.fetch_max(claims.exp, Ordering::SeqCst);
        Ok(())
    }

    /// Whether viewer input may pass at `now`: a token was accepted and `now` is at most
    /// [`CLOCK_SKEW_SECS`] past its `exp`.
    #[must_use]
    pub fn allows(&self, now: u64) -> bool {
        let until = self.until.load(Ordering::SeqCst);
        until != 0 && now <= until.saturating_add(CLOCK_SKEW_SECS)
    }
}

/// Feeds every `control_token` on `inbound` into `grant` before its message moves on, so the
/// message's own data is already filtered under the grant it carried. A refused token is logged
/// and does not end the stream.
pub fn accepting<I>(
    inbound: I,
    grant: Arc<StreamGrant>,
    keys: Arc<TrustedKeys>,
) -> impl Stream<Item = Result<StreamDesktopRequest, Status>> + Send + Unpin + 'static
where
    I: Stream<Item = Result<StreamDesktopRequest, Status>> + Send + Unpin + 'static,
{
    inbound.map(move |item| {
        if let Ok(m) = &item {
            if !m.control_token.is_empty() {
                let now = unix_now();
                let _ = grant.accept(&keys.snapshot(now), &m.control_token, now);
            }
        }
        item
    })
}

#[cfg(test)]
mod tests {
    use exec_token::{mint_control, ControlClaims, SigningKey, AUDIENCE_DESKTOP_CONTROL};

    use super::*;

    const NOW: u64 = 1_000_000;
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

    fn setup() -> (SigningKey, KeySet) {
        let key = SigningKey::generate("g1");
        let mut keys = KeySet::new();
        assert!(keys.insert(&key.kid, &key.public_key_bytes(), 0, u64::MAX));
        (key, keys)
    }

    fn token(key: &SigningKey, sub: &str, exp: u64) -> String {
        let claims = ControlClaims {
            jti: "j1".into(),
            iss: "policy-guard".into(),
            aud: AUDIENCE_DESKTOP_CONTROL.into(),
            sub: sub.into(),
            uid: "user".into(),
            iat: exp - 60,
            exp,
        };
        mint_control(key, &claims).unwrap()
    }

    #[test]
    fn a_grant_allows_input_until_exactly_the_clock_skew_past_exp() {
        let (key, keys) = setup();
        let grant = StreamGrant::new(AGENT);
        assert!(!grant.allows(0));
        assert!(!grant.allows(NOW));
        let exp = NOW + 60;
        grant.accept(&keys, &token(&key, AGENT, exp), NOW).unwrap();
        assert!(grant.allows(NOW));
        assert!(grant.allows(exp + CLOCK_SKEW_SECS));
        assert!(!grant.allows(exp + CLOCK_SKEW_SECS + 1));
    }

    #[test]
    fn an_older_token_never_shortens_the_grant() {
        let (key, keys) = setup();
        let grant = StreamGrant::new(AGENT);
        grant
            .accept(&keys, &token(&key, AGENT, NOW + 60), NOW)
            .unwrap();
        grant
            .accept(&keys, &token(&key, AGENT, NOW + 30), NOW)
            .unwrap();
        assert!(grant.allows(NOW + 60 + CLOCK_SKEW_SECS));
    }

    #[test]
    fn the_agent_matches_ascii_case_insensitively() {
        let (key, keys) = setup();
        let grant = StreamGrant::new(AGENT);
        let lower = token(&key, &AGENT.to_ascii_lowercase(), NOW + 60);
        assert_eq!(grant.accept(&keys, &lower, NOW), Ok(()));
    }

    #[test]
    fn refusals_name_their_reason_and_grant_nothing() {
        let (key, keys) = setup();
        let (none, grant) = (KeySet::new(), StreamGrant::new(AGENT));
        let other = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
        let cases = [
            (&none, token(&key, AGENT, NOW + 60), "control_token_invalid"),
            (&keys, "v4.public.garbage".into(), "control_token_invalid"),
            (&keys, token(&key, AGENT, NOW - 10), "control_token_expired"),
            (
                &keys,
                token(&key, other, NOW + 60),
                "control_token_mismatch",
            ),
            (
                &keys,
                token(&key, "not-a-ulid", NOW + 60),
                "control_token_mismatch",
            ),
        ];
        for (keys, token, reason) in cases {
            assert_eq!(grant.accept(keys, &token, NOW), Err(reason));
        }
        assert!(!grant.allows(NOW));
    }
}
