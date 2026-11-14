//! The execute RPCs of the `Computer` service: the action token is verified on arrival, before
//! the action is claimed and carried out.

use exec_token::CLOCK_SKEW_SECS;
use guard_proto::computer::v1::{
    ExecuteComputerActionRequest, ExecuteComputerActionResponse, ExecuteFileActionRequest,
    ExecuteFileActionResponse,
};
use serde_json::Value;
use service_kit::mtls::peer_spiffe_id;
use token_verify::action::{verify, Bound, Refusal};
use token_verify::input::input_of;
use tonic::{Request, Response, Status};

use super::auth::{check_executor, ids, is_ulid};
use super::ComputerService;
use crate::execute::{hash_of, ActionRequest, Outcome, STATUS_EXECUTED};
use crate::files::{action_of, FileOutcome};

impl ComputerService {
    /// Verifies the action token of an execute call on arrival, before anything is woken,
    /// claimed or audited, and records in `req` whether it had expired. `UNAVAILABLE`
    /// (`token_keys_unavailable`) without keys; `FAILED_PRECONDITION` `token_missing`,
    /// `token_invalid` or `token_mismatch` (minted for another action, user, task, request or
    /// decision). Expiry is judged on the lifecycle's clock; an expired token is the claim's call.
    fn verify_token(&self, req: &mut ActionRequest, arguments: &Value) -> Result<(), Status> {
        let keys = self
            .keys
            .as_ref()
            .map(|k| k.snapshot())
            .filter(|k| !k.is_empty())
            .ok_or_else(|| Status::unavailable("token_keys_unavailable"))?;
        let now = u64::try_from(self.lifecycle.clock.now_secs()).unwrap_or(0);
        let bound = Bound {
            agent_id: &req.agent_id,
            tool_ref: &req.tool_ref,
            destination: &req.destination,
            credential_handle: &req.credential_handle,
            arguments,
        };
        let verified = verify(&req.execution_token, &keys, &bound, now, CLOCK_SKEW_SECS)
            .map_err(|r| Status::failed_precondition(r.as_str()))?;
        if !verified.matches_request(
            &req.user_id,
            &req.task_id,
            &req.request_id,
            &req.decision_id,
        ) {
            tracing::warn!(
                reason = Refusal::Mismatch.as_str(),
                decision_id = %req.decision_id,
                "action token refused"
            );
            return Err(Status::failed_precondition(Refusal::Mismatch.as_str()));
        }
        req.token_expired = verified.expired;
        Ok(())
    }

    pub(super) async fn execute_computer(
        &self,
        request: Request<ExecuteComputerActionRequest>,
    ) -> Result<Response<ExecuteComputerActionResponse>, Status> {
        check_executor(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        for (name, id) in [
            ("decision_id", &r.decision_id),
            ("request_id", &r.request_id),
            ("task_id", &r.task_id),
        ] {
            if !is_ulid(id) {
                return Err(Status::invalid_argument(format!("{name} must be a ULID")));
            }
        }
        let arguments = action_hash::canonical_arguments(&r.arguments)
            .map_err(|_| Status::invalid_argument("arguments_not_canonical_json"))?;
        let input = input_of(&r.tool_ref, &arguments)
            .ok_or_else(|| Status::invalid_argument("unsupported_action"))?;
        let action_hash = hash_of(
            &r.user_id,
            &r.agent_id,
            &r.task_id,
            &r.tool_ref,
            &r.destination,
            &r.credential_handle,
            &arguments,
        );
        let mut req = ActionRequest {
            decision_id: r.decision_id,
            request_id: r.request_id,
            task_id: r.task_id,
            user_id: r.user_id,
            agent_id: r.agent_id,
            tool_ref: r.tool_ref,
            action_hash,
            token_expired: false,
            execution_token: r.execution_token,
            arguments: r.arguments,
            destination: r.destination,
            credential_handle: r.credential_handle,
        };
        self.verify_token(&mut req, &arguments)?;
        let (result, content_type, already_executed) =
            match self.lifecycle.execute_action(&req, &input).await? {
                // A join answers exactly as the run it joined: the worker sees no difference.
                Outcome::Executed(out) | Outcome::Joined(out) => {
                    (out.result, out.content_type, false)
                }
                Outcome::Replayed(summary) => (summary.into_bytes(), String::new(), true),
            };
        Ok(Response::new(ExecuteComputerActionResponse {
            status: STATUS_EXECUTED.to_string(),
            result,
            already_executed,
            content_type,
        }))
    }

    pub(super) async fn execute_file(
        &self,
        request: Request<ExecuteFileActionRequest>,
    ) -> Result<Response<ExecuteFileActionResponse>, Status> {
        check_executor(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        for (name, id) in [
            ("decision_id", &r.decision_id),
            ("request_id", &r.request_id),
            ("task_id", &r.task_id),
        ] {
            if !is_ulid(id) {
                return Err(Status::invalid_argument(format!("{name} must be a ULID")));
            }
        }
        let arguments = action_hash::canonical_arguments(&r.arguments)
            .map_err(|_| Status::invalid_argument("arguments_not_canonical_json"))?;
        let action = action_of(&r.tool_ref, &arguments)
            .ok_or_else(|| Status::invalid_argument("unsupported_action"))?;
        let action_hash = hash_of(
            &r.user_id,
            &r.agent_id,
            &r.task_id,
            &r.tool_ref,
            &r.destination,
            &r.credential_handle,
            &arguments,
        );
        let mut req = ActionRequest {
            decision_id: r.decision_id,
            request_id: r.request_id,
            task_id: r.task_id,
            user_id: r.user_id,
            agent_id: r.agent_id,
            tool_ref: r.tool_ref,
            action_hash,
            token_expired: false,
            execution_token: r.execution_token,
            arguments: r.arguments,
            destination: r.destination,
            credential_handle: r.credential_handle,
        };
        self.verify_token(&mut req, &arguments)?;
        let files = self
            .files
            .as_ref()
            .ok_or_else(|| Status::unavailable("files_unavailable"))?;
        let (result, already_executed) = match files.execute(&req, &action).await? {
            FileOutcome::Result(v) => (v.to_string().into_bytes(), false),
            FileOutcome::Replayed(summary) => (summary.into_bytes(), true),
        };
        Ok(Response::new(ExecuteFileActionResponse {
            status: STATUS_EXECUTED.to_string(),
            result,
            already_executed,
        }))
    }
}
