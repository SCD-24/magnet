use std::time::Duration;

use serde_json::{json, Value};
use token_verify::input::is_home_read;

use super::capture::RESULT_MAX_BYTES;
use super::input::{bad_input, user_name, InputOutput, CONTENT_TYPE_JSON};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, HostError, Output};

pub(super) const HOME_FILES_SCRIPT: &str = include_str!("home_files.py");
pub(super) const HOME_FILES_TIMEOUT: Duration = Duration::from_secs(20);
const HOME_FILES_KILL_GRACE: Duration = Duration::from_secs(5);
pub(super) const HOME_FILES_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
const HOME_PATH_MAX_BYTES: usize = 1_024;
const SETPRIV_FLAGS: [&str; 5] = ["--clear-groups", "--no-new-privs", "--", "env", "-i"];
const LABEL: &str = "home_files";

const HOME_ARITY: [(&str, usize); 7] = [
    ("home_read", 3),
    ("home_list", 2),
    ("home_grep", 4),
    ("home_glob", 3),
    ("home_write", 4),
    ("home_edit", 3),
    ("home_delete", 2),
];

fn path_ok(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= HOME_PATH_MAX_BYTES
        && !path.starts_with('/')
        && !path.contains(['\0', '\\'])
        && !path.split('/').any(|segment| segment == "..")
}

fn request_of(kind: &str, args: &[String]) -> Result<String, DesktopError> {
    let arity = HOME_ARITY.iter().find(|(k, _)| *k == kind).map(|(_, n)| *n);
    let path_valid = args.first().is_some_and(|p| path_ok(p));
    if arity != Some(args.len()) || !path_valid {
        return Err(bad_input("malformed input arguments"));
    }
    Ok(json!({"kind": kind, "args": args}).to_string())
}

fn result_of(out: &Output) -> Result<InputOutput, DesktopError> {
    if !out.ok() {
        tracing::warn!(status = out.status, "home file helper failed");
        return Err(DesktopError::CommandFailed {
            cmd: LABEL.into(),
            status: out.status,
        });
    }
    if out.stdout.len() > RESULT_MAX_BYTES {
        return Err(helper_error("home file helper output is too large"));
    }
    match serde_json::from_str::<Value>(&out.stdout) {
        Ok(Value::Object(_)) => Ok(InputOutput {
            result: out.stdout.clone().into_bytes(),
            content_type: CONTENT_TYPE_JSON,
        }),
        _ => Err(helper_error("home file helper printed no JSON")),
    }
}

fn helper_error(message: &str) -> DesktopError {
    DesktopError::Host(HostError(message.into()))
}

impl DesktopManager {
    pub(super) async fn home_input(
        &self,
        id: &str,
        kind: &str,
        args: &[String],
    ) -> Result<InputOutput, DesktopError> {
        self.check_home_control(id, kind)?;
        let request = request_of(kind, args)?;
        let user = user_name(id);
        let Some(uid) = self.home_owner(&user).await? else {
            return Err(bad_input("the agent has no home"));
        };
        let cmd = self.home_files_cmd(uid, &user, request);
        let run = self.host.run(&cmd);
        let waited = tokio::time::timeout(HOME_FILES_TIMEOUT + HOME_FILES_KILL_GRACE, run).await;
        let out = waited.map_err(|_| helper_error("home file helper timed out"))??;
        result_of(&out)
    }

    fn check_home_control(&self, id: &str, kind: &str) -> Result<(), DesktopError> {
        if is_home_read(kind) || !self.held_by_user.lock().unwrap().contains(id) {
            return Ok(());
        }
        tracing::warn!(
            user = %user_name(id),
            kind,
            "control_held_by_user: home change refused while the user holds the lock"
        );
        Err(DesktopError::ControlHeldByUser)
    }

    fn home_files_cmd(&self, uid: u32, user: &str, request: String) -> Cmd {
        let mut argv = vec![format!("--reuid={uid}"), format!("--regid={uid}")];
        argv.extend(SETPRIV_FLAGS.map(String::from));
        argv.push(format!("HOME={}", self.home(user)));
        argv.push(format!("PATH={HOME_FILES_PATH}"));
        argv.extend(["timeout", "-s", "KILL"].map(String::from));
        argv.push(HOME_FILES_TIMEOUT.as_secs().to_string());
        argv.extend(["python3", "-I", "-c", HOME_FILES_SCRIPT].map(String::from));
        let mut cmd = Cmd::new("setpriv", argv);
        cmd.stdin = Some(request);
        cmd
    }
}
