//! The value-free summary of an executed action, recorded with its audit.

use call_shape::{exit_error_class, shape_of_command, CallShape};
use serde_json::Value;
use tonic::Status;

use crate::desktop::AgentOutput;
use crate::execute::{ActionRequest, Input};
use crate::files::{named_shape, OutcomeSummary};

use token_verify::input::is_home_file;

use super::action::{EXEC_KIND, EXEC_ROOT_KIND};

/// The tool a home input is audited as.
const FILES_TOOL: &str = "files";
/// The prefix of every home input kind, before its files action name.
const HOME_KIND_PREFIX: &str = "home_";

/// Whether `kind` runs a shell command (`exec` or `exec_root`).
fn runs_command(kind: &str) -> bool {
    kind == EXEC_KIND || kind == EXEC_ROOT_KIND
}

/// Value-free summary of an executed action. An `exec` or `exec_root` is shaped from its command (flag and
/// variable names only) and classed by the daemon's `exit_code` (absent: `timed_out`); a home
/// input is `{tool: "files", names: [action]}` and a result carrying `{"error": code}` is classed
/// `code`, as a files action is; any other kind is `{tool: kind, names: [kind]}`. A failed call
/// is classed `rpc:<code>`. Infallible.
pub(crate) fn summarize(
    req: &ActionRequest,
    input: &Input,
    done: &Result<AgentOutput, Status>,
    duration_ms: u64,
) -> OutcomeSummary {
    let call_shape = call_shape_of(req, input);
    let error_class = match done {
        Err(status) => Some(format!("rpc:{:?}", status.code())),
        Ok(output) if runs_command(input.kind) => {
            let result: Value = serde_json::from_slice(&output.result).unwrap_or(Value::Null);
            let code = result["exit_code"]
                .as_i64()
                .and_then(|c| i32::try_from(c).ok());
            (code != Some(0)).then(|| exit_error_class(code))
        }
        Ok(output) if is_home_file(input.kind) => files_error_class(&output.result),
        Ok(_) => None,
    };
    OutcomeSummary {
        call_shape,
        status: if error_class.is_some() { "error" } else { "ok" },
        error_class,
        duration_ms,
    }
}

/// The shape of `input`'s call: an `exec` or `exec_root` from its command, a home input as the
/// files tool with its action name, any other kind by its name.
fn call_shape_of(req: &ActionRequest, input: &Input) -> CallShape {
    if runs_command(input.kind) {
        let args: Value = serde_json::from_slice(&req.arguments).unwrap_or(Value::Null);
        shape_of_command(args.get("command").and_then(Value::as_str).unwrap_or(""))
    } else if let Some(action) = home_action(input.kind) {
        named_shape(FILES_TOOL, action)
    } else {
        named_shape(input.kind, input.kind)
    }
}

/// The files action name of a home input kind (`home_read` is `read`); `None` for any other kind.
fn home_action(kind: &str) -> Option<&str> {
    is_home_file(kind)
        .then(|| kind.strip_prefix(HOME_KIND_PREFIX))
        .flatten()
}

/// The error class of a files-style result: the code of a `{"error": code}` body (a code that is
/// not a string is `error`), `None` for any other body.
fn files_error_class(result: &[u8]) -> Option<String> {
    let body: Value = serde_json::from_slice(result).unwrap_or(Value::Null);
    body.get("error")
        .map(|e| e.as_str().unwrap_or("error").to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(command: &str) -> ActionRequest {
        ActionRequest {
            decision_id: String::new(),
            request_id: String::new(),
            task_id: String::new(),
            user_id: String::new(),
            agent_id: String::new(),
            tool_ref: String::new(),
            action_hash: [0; 32],
            token_expired: false,
            execution_token: String::new(),
            arguments: serde_json::to_vec(&serde_json::json!({ "command": command })).unwrap(),
            destination: String::new(),
            credential_handle: String::new(),
        }
    }

    fn exec_out(json: &str) -> AgentOutput {
        AgentOutput {
            result: json.as_bytes().to_vec(),
            content_type: "application/json".to_string(),
            ..Default::default()
        }
    }

    fn exec(command: &str, out: AgentOutput) -> OutcomeSummary {
        exec_as(EXEC_KIND, command, out)
    }

    fn exec_as(kind: &'static str, command: &str, out: AgentOutput) -> OutcomeSummary {
        let input = Input {
            kind,
            args: vec![command.to_string()],
        };
        summarize(&request(command), &input, &Ok(out), 7)
    }

    #[test]
    fn exec_root_is_summarized_like_exec_without_command_values() {
        let cmd = "dnf install --assumeyes secret-pkg";
        let out = r#"{"exit_code":1,"stdout":"","stderr":""}"#;
        let s = exec_as(EXEC_ROOT_KIND, cmd, exec_out(out));
        assert_eq!(s, exec(cmd, exec_out(out)));
        assert_eq!(s.error_class.as_deref(), Some("exit:1"));
        assert!(!s.to_json().to_string().contains("secret-pkg"));
    }

    #[test]
    fn exec_exit_128_is_classed_and_command_values_are_absent() {
        let cmd = "git push --force https://user:hunter2@host/repo.git";
        let s = exec(
            cmd,
            exec_out(r#"{"exit_code":128,"stdout":"","stderr":""}"#),
        );
        assert_eq!(s.status, "error");
        assert_eq!(s.error_class.as_deref(), Some("exit:128"));
        assert_eq!(s.duration_ms, 7);
        assert_eq!(s.call_shape.program, "git");
        let text = s.to_json().to_string();
        assert!(!text.contains("hunter2") && !text.contains("host/repo"));
    }

    #[test]
    fn exec_without_exit_code_is_timed_out() {
        let s = exec("sleep 99", exec_out(r#"{"stdout":""}"#));
        assert_eq!(s.status, "error");
        assert_eq!(s.error_class.as_deref(), Some("timed_out"));
    }

    #[test]
    fn exec_exit_zero_is_ok() {
        let s = exec("ls -la", exec_out(r#"{"exit_code":0}"#));
        assert_eq!((s.status, s.error_class), ("ok", None));
    }

    #[test]
    fn other_kinds_are_shaped_by_kind() {
        let input = Input {
            kind: "click",
            args: vec![],
        };
        let ok = summarize(&request(""), &input, &Ok(exec_out("{}")), 1);
        assert_eq!(ok.call_shape, named_shape("click", "click"));
        assert_eq!(ok.status, "ok");
        let failed = summarize(&request(""), &input, &Err(Status::internal("x")), 1);
        assert_eq!(failed.status, "error");
        assert_eq!(failed.error_class.as_deref(), Some("rpc:Internal"));
    }
}
