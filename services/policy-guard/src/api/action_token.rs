//! The action token returned with every ALLOW of a runtime-executed tool.

use exec_token::{ActionClaims, AUDIENCE_AGENT_COMPUTER};
use guard_proto::guard::v1::{ActionKind, ActionOutcome, Outcome as PbOutcome};
use tonic::Status;

use super::convert::new_ulid;
use super::propose::Call;
use super::record::TOKEN_ISSUER;
use crate::eval::is_runtime_executed;
use crate::token;

impl Call<'_> {
    /// True when an ALLOW of this request must carry an action token: a computer or files
    /// tool call, which the Computer Runtime executes on the strength of that token.
    pub(super) fn needs_action_token(&self) -> bool {
        self.req.kind == ActionKind::ToolCall as i32 && is_runtime_executed(&self.req.tool_ref)
    }

    /// Adds the action token to `out` when it is an ALLOW that needs one. The token lives from
    /// `decided_at` for the computer decision TTL, so every replay of the same decision gets the
    /// same expiry and never extends the ALLOW.
    pub(super) fn with_action_token(
        &self,
        mut out: ActionOutcome,
        decided_at: i64,
    ) -> Result<ActionOutcome, Status> {
        if out.outcome != PbOutcome::Allow as i32 || !self.needs_action_token() {
            return Ok(out);
        }
        let claims = self.action_claims(&out.decision_id, decided_at)?;
        let minted = token::mint_action(&self.d.keyring.current(), &claims, token::unix_now())
            .map_err(|e| {
                tracing::error!(error = ?e, decision_id = %out.decision_id, "action token mint failed");
                Status::unavailable("signing_unavailable")
            })?;
        out.execution_token = minted.token;
        Ok(out)
    }

    fn action_claims(&self, decision_id: &str, decided_at: i64) -> Result<ActionClaims, Status> {
        let ttl = self.d.computer_decision_ttl_secs;
        let (Ok(iat), Ok(ttl)) = (u64::try_from(decided_at), u64::try_from(ttl)) else {
            tracing::error!(decided_at, ttl, decision_id, "action token window invalid");
            return Err(Status::unavailable("signing_unavailable"));
        };
        Ok(ActionClaims {
            jti: new_ulid(),
            iss: TOKEN_ISSUER.to_string(),
            aud: AUDIENCE_AGENT_COMPUTER.to_string(),
            sub: self.req.agent_id.clone(),
            uid: self.tp.user_id.clone(),
            tid: self.req.task_id.clone(),
            rid: self.req.request_id.clone(),
            did: decision_id.to_string(),
            tool: self.req.tool_ref.clone(),
            ah: hex::encode(self.hash),
            iat,
            exp: iat.saturating_add(ttl),
            una: self.req.unattended || self.tp.unattended(),
        })
    }
}
