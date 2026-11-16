//! The execute RPCs of the `Computer` service: the action token is verified on arrival, before
//! the action is claimed and carried out. A `files@1` call on a `~/` path reads or changes the
//! agent's home folder inside its VM, so it runs as a computer action does; every other files
//! call goes to object storage.

use exec_token::CLOCK_SKEW_SECS;
use guard_proto::computer::v1::{
    ExecuteComputerActionRequest, ExecuteComputerActionResponse, ExecuteFileActionRequest,
    ExecuteFileActionResponse,
};
use serde_json::Value;
use service_kit::mtls::peer_spiffe_id;
use token_verify::action::{verify, Bound, Refusal};
use token_verify::input::{input_of, is_home_file, Input};
use tonic::{Code, Request, Response, Status};

use super::auth::{check_executor, ids, is_ulid};
use super::ComputerService;
use crate::execute::{hash_of, ActionRequest, Outcome, STATUS_EXECUTED};
use crate::files::{action_of, FileOutcome, TOOL_PREFIX as FILES_PREFIX};

/// The only tool references `ExecuteComputerAction` carries out.
const COMPUTER_PREFIX: &str = "computer@1:";
/// What the lifecycle answers when this runtime carries out no VM actions.
const ACTIONS_UNAVAILABLE: &str = "actions_unavailable";
/// What a `~/` files call answers when this runtime carries out no VM actions.
const COMPUTER_UNAVAILABLE: &str = "computer_unavailable";

/// The fields both execute requests carry.
struct Call {
    decision_id: String,
    request_id: String,
    task_id: String,
    user_id: String,
    agent_id: String,
    tool_ref: String,
    arguments: Vec<u8>,
    destination: String,
    credential_handle: String,
    execution_token: String,
}

impl From<ExecuteComputerActionRequest> for Call {
    fn from(r: ExecuteComputerActionRequest) -> Self {
        Self {
            decision_id: r.decision_id,
            request_id: r.request_id,
            task_id: r.task_id,
            user_id: r.user_id,
            agent_id: r.agent_id,
            tool_ref: r.tool_ref,
            arguments: r.arguments,
            destination: r.destination,
            credential_handle: r.credential_handle,
            execution_token: r.execution_token,
        }
    }
}

impl From<ExecuteFileActionRequest> for Call {
    fn from(r: ExecuteFileActionRequest) -> Self {
        Self {
            decision_id: r.decision_id,
            request_id: r.request_id,
            task_id: r.task_id,
            user_id: r.user_id,
            agent_id: r.agent_id,
            tool_ref: r.tool_ref,
            arguments: r.arguments,
            destination: r.destination,
            credential_handle: r.credential_handle,
            execution_token: r.execution_token,
        }
    }
}

impl Call {
    /// Checks the ids of the call and returns its arguments, which must be canonical JSON.
    fn checked(&self) -> Result<Value, Status> {
        ids(&self.user_id, &self.agent_id)?;
        for (name, id) in [
            ("decision_id", &self.decision_id),
            ("request_id", &self.request_id),
            ("task_id", &self.task_id),
        ] {
            if !is_ulid(id) {
                return Err(Status::invalid_argument(format!("{name} must be a ULID")));
            }
        }
        action_hash::canonical_arguments(&self.arguments)
            .map_err(|_| Status::invalid_argument("arguments_not_canonical_json"))
    }

    /// The request of this call, whose Action Hash binds its canonical `arguments`.
    fn into_request(self, arguments: &Value) -> ActionRequest {
        let action_hash = hash_of(
            &self.user_id,
            &self.agent_id,
            &self.task_id,
            &self.tool_ref,
            &self.destination,
            &self.credential_handle,
            arguments,
        );
        ActionRequest {
            decision_id: self.decision_id,
            request_id: self.request_id,
            task_id: self.task_id,
            user_id: self.user_id,
            agent_id: self.agent_id,
            tool_ref: self.tool_ref,
            action_hash,
            token_expired: false,
            execution_token: self.execution_token,
            arguments: self.arguments,
            destination: self.destination,
            credential_handle: self.credential_handle,
        }
    }
}

/// The input of a `computer@1:` call; `INVALID_ARGUMENT` (`unsupported_action`) for any other
/// tool reference, a `files@1` one included, and for arguments the tool does not take.
fn computer_input(tool_ref: &str, arguments: &Value) -> Result<Input, Status> {
    tool_ref
        .starts_with(COMPUTER_PREFIX)
        .then(|| input_of(tool_ref, arguments))
        .flatten()
        .ok_or_else(|| Status::invalid_argument("unsupported_action"))
}

/// The home input of a `files@1:` call on a `~/` path; `None` for every other call.
fn home_input(tool_ref: &str, arguments: &Value) -> Option<Input> {
    tool_ref
        .starts_with(FILES_PREFIX)
        .then(|| input_of(tool_ref, arguments))
        .flatten()
        .filter(|input| is_home_file(input.kind))
}

/// A lifecycle without an action store carries out no VM actions: for a `~/` files call that
/// is `FAILED_PRECONDITION` (`computer_unavailable`). Every other status is kept.
fn no_computer(status: Status) -> Status {
    if status.code() == Code::Unavailable && status.message() == ACTIONS_UNAVAILABLE {
        Status::failed_precondition(COMPUTER_UNAVAILABLE)
    } else {
        status
    }
}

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

    /// Carries `input` out on the agent's VM: its result, content type and whether it was a
    /// replay. A join answers exactly as the run it joined: the worker sees no difference.
    async fn run_input(
        &self,
        req: &ActionRequest,
        input: &Input,
    ) -> Result<(Vec<u8>, String, bool), Status> {
        Ok(match self.lifecycle.execute_action(req, input).await? {
            Outcome::Executed(out) | Outcome::Joined(out) => (out.result, out.content_type, false),
            Outcome::Replayed(summary) => (summary.into_bytes(), String::new(), true),
        })
    }

    pub(super) async fn execute_computer(
        &self,
        request: Request<ExecuteComputerActionRequest>,
    ) -> Result<Response<ExecuteComputerActionResponse>, Status> {
        check_executor(&peer_spiffe_id(&request)?)?;
        let call = Call::from(request.into_inner());
        let arguments = call.checked()?;
        let input = computer_input(&call.tool_ref, &arguments)?;
        let mut req = call.into_request(&arguments);
        self.verify_token(&mut req, &arguments)?;
        let (result, content_type, already_executed) = self.run_input(&req, &input).await?;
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
        let call = Call::from(request.into_inner());
        let arguments = call.checked()?;
        if let Some(input) = home_input(&call.tool_ref, &arguments) {
            return self.execute_home(call, &arguments, &input).await;
        }
        let action = action_of(&call.tool_ref, &arguments)
            .ok_or_else(|| Status::invalid_argument("unsupported_action"))?;
        let mut req = call.into_request(&arguments);
        self.verify_token(&mut req, &arguments)?;
        let files = self
            .files
            .as_ref()
            .ok_or_else(|| Status::unavailable("files_unavailable"))?;
        let (result, already_executed) = match files.execute(&req, &action).await? {
            FileOutcome::Result(v) => (v.to_string().into_bytes(), false),
            FileOutcome::Replayed(summary) => (summary.into_bytes(), true),
        };
        Ok(file_response(result, already_executed))
    }

    /// Carries a `~/` files call out on the agent's VM as a computer action is, after verifying
    /// its token; `FAILED_PRECONDITION` (`computer_unavailable`) when this runtime has no VMs.
    async fn execute_home(
        &self,
        call: Call,
        arguments: &Value,
        input: &Input,
    ) -> Result<Response<ExecuteFileActionResponse>, Status> {
        let mut req = call.into_request(arguments);
        self.verify_token(&mut req, arguments)?;
        let (result, _content_type, already_executed) =
            self.run_input(&req, input).await.map_err(no_computer)?;
        Ok(file_response(result, already_executed))
    }
}

/// The answer of a files call that ran (or replayed).
fn file_response(result: Vec<u8>, already_executed: bool) -> Response<ExecuteFileActionResponse> {
    Response::new(ExecuteFileActionResponse {
        status: STATUS_EXECUTED.to_string(),
        result,
        already_executed,
    })
}
