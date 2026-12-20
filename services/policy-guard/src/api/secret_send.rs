use tonic::Status;

use super::convert::store_err;
use super::decide::{Evaluated, Facts};
use super::propose::Call;
use crate::eval::secrets_send::{self, SendArgs};
use crate::eval::{Decision, Outcome, RiskClass};
use crate::store::UserSecret;

impl Call<'_> {
    pub(super) fn send_args(&self) -> Option<SendArgs> {
        secrets_send::is_secrets_send(&self.req.tool_ref)
            .then(|| secrets_send::parse_args(&self.args))
            .flatten()
    }

    pub(super) fn credential(&self) -> String {
        if !secrets_send::is_secrets_send(&self.req.tool_ref) {
            return self.req.credential_handle.clone();
        }
        self.send_args().map_or_default(|a| a.cred())
    }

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
        if args.method == "POST" && facts.risk == RiskClass::Read {
            return Ok(SendGate::Stop(secrets_send::risk_mismatch()));
        }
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

pub(super) enum SendGate {
    Pass,
    Stop(Decision),
    AskEach,
}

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
