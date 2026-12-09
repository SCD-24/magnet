//! `secrets@1:send` on the proposal path: the Guard reads the user's secret and checks the call
//! against it before any token is signed, and takes the credential handle of the token from the
//! `secret` argument, never from the request (#45 path 1).

use tonic::Status;

use super::convert::store_err;
use super::decide::Facts;
use super::propose::Call;
use crate::eval::secrets_send::{self, SendArgs};
use crate::eval::{Decision, RiskClass};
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

    /// The hard checks of a `secrets@1:send`; `None` for any other tool and when every condition
    /// holds. Runs only once the agent's grant covers the action, so a call the grant refuses
    /// anyway never learns whether a secret exists. Fails closed: a secret that cannot be read
    /// fails the proposal (`store_unavailable`), it is never taken as "no restriction".
    ///
    /// # Errors
    /// The secret could not be read.
    pub(super) async fn secrets_send_gate(
        &self,
        facts: &Facts,
    ) -> Result<Option<Decision>, Status> {
        if !secrets_send::is_secrets_send(&self.req.tool_ref)
            || !secrets_send::grant_allows(facts.grant.as_ref(), &self.req.tool_ref)
        {
            return Ok(None);
        }
        let call = secrets_send::Call {
            agent_id: &self.req.agent_id,
            is_sub_agent: self.sub.is_some(),
            credential_handle: &self.req.credential_handle,
            destination: &self.req.destination,
        };
        let args = match secrets_send::check_call(&call, secrets_send::parse_args(&self.args)) {
            Ok(args) => args,
            Err(blocked) => return Ok(Some(blocked)),
        };
        // A POST changes things at the destination: the registry must not call it a read.
        if args.method == "POST" && facts.risk == RiskClass::Read {
            return Ok(Some(secrets_send::risk_mismatch()));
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
            return Ok(Some(blocked));
        }
        self.window_gate(&args, secret.as_ref()).await
    }

    /// "Ask me each time": a secret with `ask_each_time` is sent only while a window of this task
    /// is open for the caller and the secret. No window is `secret_needs_window`, for attended
    /// and unattended runs alike (nothing asks the user here: the window is the answer). A window
    /// whose secret was detached or revoked is closed for good first, so re-attaching the secret
    /// never brings it back. A read that fails fails the proposal, never "open".
    async fn window_gate(
        &self,
        args: &SendArgs,
        secret: Option<&UserSecret>,
    ) -> Result<Option<Decision>, Status> {
        if !secret.is_some_and(|s| s.ask_each_time) {
            return Ok(None);
        }
        let open = self
            .d
            .store
            .has_open_secret_window(
                &self.tp.user_id,
                &self.req.agent_id,
                &self.req.task_id,
                &args.secret,
            )
            .await
            .map_err(|e| store_err(&e))?;
        Ok((!open).then(secrets_send::needs_window))
    }
}
