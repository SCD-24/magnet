//! Home file inputs (`home_read`, `home_list`, `home_grep`, `home_glob`, `home_write`,
//! `home_edit`, `home_delete`): an embedded python3 helper reads or changes a file under the
//! agent's home. It runs as the agent's own Linux user (never as root) through `setpriv`, with
//! a cleared environment holding only `HOME` and `PATH`, and takes the request on stdin. None of
//! these kinds needs the desktop or a display; while the user holds control only reads run.

use std::time::Duration;

use serde_json::{json, Value};
use token_verify::input::is_home_read;

use super::capture::RESULT_MAX_BYTES;
use super::input::{bad_input, user_name, InputOutput, CONTENT_TYPE_JSON};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, HostError, Output};

/// The helper: one JSON request `{kind, args}` on stdin, one JSON result on stdout; an expected
/// failure is `{"error": code}`, anything else exits non-zero with nothing printed.
pub(super) const HOME_FILES_SCRIPT: &str = include_str!("home_files.py");
/// Wall-clock limit of one helper run; past it `timeout` kills the helper.
pub(super) const HOME_FILES_TIMEOUT: Duration = Duration::from_secs(20);
/// How much longer the daemon waits for the killed helper before it gives up on it.
const HOME_FILES_KILL_GRACE: Duration = Duration::from_secs(5);
/// `PATH` of the helper (its environment is cleared).
pub(super) const HOME_FILES_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
/// Longest home path (after its `~/`), in bytes, as token-verify allows it.
const HOME_PATH_MAX_BYTES: usize = 1_024;
/// The `setpriv` flags after the uid and gid: no supplementary groups, no new privileges, and
/// `env -i` so the helper starts with an empty environment.
const SETPRIV_FLAGS: [&str; 5] = ["--clear-groups", "--no-new-privs", "--", "env", "-i"];
/// The label of the helper in errors and logs.
const LABEL: &str = "home_files";

/// Every home kind and its number of arguments; the path (list: prefix) is the first.
const HOME_ARITY: [(&str, usize); 7] = [
    ("home_read", 3),
    ("home_list", 2),
    ("home_grep", 4),
    ("home_glob", 3),
    ("home_write", 4),
    ("home_edit", 3),
    ("home_delete", 2),
];

/// Whether `path` is a relative home path without NUL, backslash or a `..` component.
fn path_ok(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= HOME_PATH_MAX_BYTES
        && !path.starts_with('/')
        && !path.contains(['\0', '\\'])
        && !path.split('/').any(|segment| segment == "..")
}

/// The helper's request, after the kind, its arity and its path are checked again here.
fn request_of(kind: &str, args: &[String]) -> Result<String, DesktopError> {
    let arity = HOME_ARITY.iter().find(|(k, _)| *k == kind).map(|(_, n)| *n);
    let path_valid = args.first().is_some_and(|p| path_ok(p));
    if arity != Some(args.len()) || !path_valid {
        return Err(bad_input("malformed input arguments"));
    }
    Ok(json!({"kind": kind, "args": args}).to_string())
}

/// The helper's JSON object as the input's result; a failed run or anything but one JSON object
/// within [`RESULT_MAX_BYTES`] is an error.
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
    /// Runs one home kind for the agent `id`. Refuses a change (anything but a read) with
    /// [`DesktopError::ControlHeldByUser`] while the user holds control, and any agent without a
    /// home owned by an agent uid.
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

    /// Refuses a home change while the user holds control; home reads stay allowed.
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

    /// `setpriv` of the helper as `uid`, with no groups, no new privileges and a cleared
    /// environment, killed by `timeout` at [`HOME_FILES_TIMEOUT`]; `request` goes on stdin.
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
