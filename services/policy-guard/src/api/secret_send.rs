//! `secrets@1:send` on the proposal path: the Guard reads the user's secret and checks the call
//! against it before any token is signed, and takes the credential handle of the token from the
//! `secret` argument, never from the request (#45 path 1).

use tonic::Status;

use super::convert::store_err;
use super::decide::{Evaluated, Facts};
use super::propose::Call;
use crate::eval::secrets_send::{self, SendArgs};
use crate::eval::{Decision, Outcome, RiskClass};
use crate::store::UserSecret;

impl Call<'_> {
    /// The send's arguments when this is a `secrets@1:send` call that parses, else `None`.
    pub(super) fn send_args(&self) -> Option<SendArgs> {
        secrets_send::is_secrets_send(&self.req.tool_ref)
            .then(|| secrets_send::parse_args(&self.args))
            .flatten()
    }

    /// The credential handle of this call: `user.<secret>` derived from the `secret` argument for a
    /// send, the request's own handle for every other tool. A send whose arguments do not parse has
    /// none; the gate has already blocked it.
    pub(super) fn credential(&self) -> String {
        if !secrets_send::is_secrets_send(&self.req.tool_ref) {
            return self.req.credential_handle.clone();
        }
        self.send_args().map_or_default(|a| a.cred())
    }

    /// The hard checks of a `secrets@1:send`; [`SendGate::Pass`] for any other tool and when every
    /// condition holds. Runs only once the agent's grant covers the action, so a call the grant
    /// refuses anyway never learns whether a secret exists. Fails closed: a secret that cannot be
    /// read fails the proposal (`store_unavailable`), it is never taken as "no restriction".
    ///
    /// # Errors
    /// The secret could not be read.
    pub(super) async fn secrets_send_gate(
        &self,
        facts: &Facts,
        approved: bool,
    ) -> Result<SendGate, Status> {
        if !secrets_send::is_secrets_send(&self.req.tool_ref)
            || !secrets_send::grant_allows(facts.grant.as_ref(), &self.req.tool_ref)
        {
            return Ok(SendGate::Pass);
        }
        let call = secrets_send::Call {
            agent_id: &self.req.agent_id,
            is_sub_agent: self.sub.is_some(),
            credential_handle: &self.req.credential_handle,
            destination: &self.req.destination,
        };
        let args = match secrets_send::check_call(&call, secrets_send::parse_args(&self.args)) {
            Ok(args) => args,
            Err(blocked) => return Ok(SendGate::Stop(blocked)),
        };
        // A POST changes things at the destination: the registry must not call it a read.
        if args.method == "POST" && facts.risk == RiskClass::Read {
            return Ok(SendGate::Stop(secrets_send::risk_mismatch()));
        }
        // A window of a secret detached from, or revoked for, this agent ends for good now, also
        // when this very send is blocked for that reason (L1).
        let ended = self
            .d
            .store
            .close_detached_secret_windows(&self.tp.user_id, &self.req.agent_id)
            .await;
        ended.map_err(|e| store_err(&e))?;
        let found = self
            .d
            .store
            .user_secret(&self.tp.user_id, &args.secret)
            .await;
        let secret = found.map_err(|e| store_err(&e))?;
        if let Some(blocked) = secrets_send::check_secret(&call, &args, secret.as_ref()) {
            return Ok(SendGate::Stop(blocked));
        }
        Ok(self.ask_each_time_gate(secret.as_ref(), approved))
    }

    /// "Ask me each time" (#45 W5): a send of such a secret needs the user's approval of this very
    /// call, every time. No window of an earlier command stands in for it. The approval is the
    /// card of this call (bound to its action hash, consumed by it), never a standing rule. A run
    /// nobody attends is refused, approved or not: nobody could answer, and a card that sits for 24
    /// hours must not let a routine use the secret later.
    fn ask_each_time_gate(&self, secret: Option<&UserSecret>, approved: bool) -> SendGate {
        if !secret.is_some_and(|s| s.ask_each_time) {
            return SendGate::Pass;
        }
        if self.req.unattended || self.tp.unattended() {
            return SendGate::Stop(secrets_send::ask_each_time(true));
        }
        if approved {
            SendGate::Pass
        } else {
            SendGate::AskEach
        }
    }
}

/// What the send gate found.
pub(super) enum SendGate {
    /// Not a send, or nothing stops it here.
    Pass,
    /// A BLOCK.
    Stop(Decision),
    /// The secret asks each time and this call is not approved yet: once every later stage would
    /// allow it, the call is an ASK instead ([`Call::ask_each_time_if_allowed`]).
    AskEach,
}

/// The ASK of a use of an "ask me each time" secret that is not approved yet, in place of what the
/// other stages decided: their ALLOW is held back until the user approves this very call, and
/// their ASK is folded into the same one card (an approval satisfies every ask). A BLOCK stays a
/// BLOCK: nothing is asked about a call that could not run anyway. The ASK carries no pull-request
/// mark and no judge reason, so its card is never convertible to a rule for those reasons.
pub(super) fn ask_instead(ev: Evaluated) -> Evaluated {
    if ev.decision.outcome == Outcome::Block {
        return ev;
    }
    Evaluated {
        decision: secrets_send::ask_each_time(false),
        pr: None,
        judge_reason: None,
        ..ev
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evaluated(decision: Decision) -> Evaluated {
        Evaluated {
            decision,
            risk: Some(RiskClass::WriteReversible),
            redirects: Some(3),
            mcp_tool: None,
            pr: None,
            judge_reason: Some("why".into()),
        }
    }

    /// An ALLOW and any ASK of a later stage become the one ASK of this call; a BLOCK stays.
    #[test]
    fn ask_instead_turns_an_allow_or_an_ask_into_the_ask_and_keeps_a_block() {
        for held in [
            Decision::allow("grant", "grant_allow"),
            Decision::ask("judge", "judge_ask"),
        ] {
            let ev = ask_instead(evaluated(held));
            assert_eq!(ev.decision.outcome, Outcome::Ask);
            assert_eq!(ev.decision.reason, "secret_ask_each_time");
            assert_eq!(
                ev.judge_reason, None,
                "the judge's words are not the card's"
            );
        }
        let blocked = ask_instead(evaluated(Decision::block("judge", "judge_block")));
        assert_eq!(blocked.decision.outcome, Outcome::Block);
        assert_eq!(blocked.decision.reason, "judge_block");
    }
}
