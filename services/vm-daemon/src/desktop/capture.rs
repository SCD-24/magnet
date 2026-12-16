//! `ui_tree` and `screenshot` inputs, the helper runner every helper mode shares, and the
//! observation an input action returns.

use std::time::Duration;

use serde_json::{json, Map, Value};

use super::input::{user_name, InputOutput, CONTENT_TYPE_JSON};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, HostError, Limits};
use crate::ui_redact::redact_capped;

/// Wall-clock limit of one `ui_tree`.
pub const UI_TREE_TIMEOUT: Duration = Duration::from_secs(20);
/// Most accessibility nodes one `ui_tree` returns.
pub const UI_TREE_MAX_NODES: usize = 1_000;
/// Largest `ui_tree` helper JSON, in bytes; the script shrinks its node budget to fit.
pub const UI_TREE_MAX_BYTES: usize = 256 * 1024;
/// Wall-clock limit of one `screenshot`.
pub const SCREENSHOT_TIMEOUT: Duration = Duration::from_secs(10);
/// Screenshots are scaled down (never up) to fit this width; it is the Xvfb screen width, so
/// pixel coordinates match `move` coordinates.
pub const SCREENSHOT_MAX_WIDTH: u32 = 1_280;
/// Screenshots are scaled down (never up) to fit this height (the Xvfb screen height).
pub const SCREENSHOT_MAX_HEIGHT: u32 = 800;
/// Largest result any input returns, in bytes. It stays well below the computer-runtime's
/// `MAX_RESULT_BYTES` (4 MiB) so a result plus its protobuf framing always decodes there, and
/// below the worker and gateway image cap (5 MiB of base64, about 3.75 MiB raw).
pub const RESULT_MAX_BYTES: usize = 3 * 1024 * 1024;
/// Largest screenshot PNG, in bytes.
pub const SCREENSHOT_MAX_BYTES: usize = RESULT_MAX_BYTES;
const _: () =
    assert!(UI_TREE_MAX_BYTES <= RESULT_MAX_BYTES && SCREENSHOT_MAX_BYTES <= RESULT_MAX_BYTES);
/// Bytes of a `ui_tree` or `screenshot` helper's stderr kept for the log.
const TOOL_STDERR_MAX_BYTES: usize = 4_096;
/// `PATH` of the helpers run as an agent user (their environment is cleared).
const AGENT_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
/// Signature every PNG starts with.
pub(super) const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
/// Media type of `screenshot` results.
pub const CONTENT_TYPE_PNG: &str = "image/png";
/// How long an input action is left to settle before its observation.
pub(super) const SETTLE: Duration = Duration::from_millis(300);
/// Wall-clock limit of one `hash` or `observe` helper run.
pub(super) const OBSERVE_TIMEOUT: Duration = Duration::from_secs(5);
/// Largest `hash`, `observe`, `find` or `set_value` helper JSON, in bytes.
pub(super) const MODE_MAX_BYTES: usize = 16 * 1024;
/// Longest role, name, title or value an observation or match keeps, in characters.
pub(super) const FIELD_MAX_CHARS: usize = 200;

/// The `ui_tree` helper, run as the agent user with `python3 -I -c <script> <max-nodes>
/// <max-bytes>`: the visible top-level X windows of `$DISPLAY`, the focused X window, and flat
/// records of the visible, on-screen AT-SPI nodes of the active frame (else the first one),
/// document subtree first, shrunk to fit the byte budget. Prints one JSON object that
/// [`crate::ui_tree::render`] turns into the text result.
/// Run with a mode first (`find`, `hash`, `observe`, `set_value` or `guarded_click`), it prints that mode's JSON.
pub(super) const UI_TREE_SCRIPT: &str = include_str!("helper.py");

impl DesktopManager {
    /// `runuser` of a daemon-chosen helper as the agent, with a cleared environment holding only
    /// the agent's home, its display with its own X cookie, and its session bus (in its run
    /// directory).
    fn as_agent<'a>(
        &self,
        id: &str,
        display: i32,
        helper: impl IntoIterator<Item = &'a str>,
    ) -> Cmd {
        let user = user_name(id);
        let mut args: Vec<String> = vec![
            "-u".into(),
            user.clone(),
            "--".into(),
            "env".into(),
            "-i".into(),
            format!("PATH={AGENT_PATH}"),
            format!("HOME={}", self.home(&user)),
            format!("DISPLAY=:{display}"),
            format!("XAUTHORITY={}", self.xauthority(&user)),
            format!(
                "DBUS_SESSION_BUS_ADDRESS=unix:path={}/bus",
                self.run_dir(&user)
            ),
        ];
        args.extend(helper.into_iter().map(String::from));
        Cmd::new("runuser", args)
    }

    /// Runs a helper and returns its stdout; a timeout, a failure or output over `max` is an
    /// error. `label` names the helper in errors and logs.
    async fn run_tool(
        &self,
        label: &str,
        cmd: &Cmd,
        timeout: Duration,
        max: usize,
    ) -> Result<Vec<u8>, DesktopError> {
        let limits = Limits {
            timeout,
            max_stdout: max,
            max_stderr: TOOL_STDERR_MAX_BYTES,
        };
        let out = self.host.run_limited(cmd, &limits).await?;
        if out.timed_out {
            return Err(DesktopError::Host(HostError(format!("{label} timed out"))));
        }
        if out.status != Some(0) {
            let stderr = String::from_utf8_lossy(&out.stderr);
            tracing::warn!(label, status = ?out.status, %stderr, "agent helper failed");
            return Err(DesktopError::CommandFailed {
                cmd: label.into(),
                status: out.status.unwrap_or(-1),
            });
        }
        if out.stdout_truncated {
            return Err(DesktopError::Host(HostError(format!(
                "{label} output exceeds {max} bytes"
            ))));
        }
        Ok(out.stdout)
    }

    /// Runs the helper in `mode` with `args` as the agent and parses the JSON it prints.
    pub(super) async fn helper_json(
        &self,
        target: (&str, i32),
        mode: &str,
        args: &[&str],
        timeout: Duration,
    ) -> Result<Value, DesktopError> {
        let helper = ["python3", "-I", "-c", UI_TREE_SCRIPT, mode];
        let cmd = self.as_agent(
            target.0,
            target.1,
            helper.into_iter().chain(args.iter().copied()),
        );
        let out = self.run_tool(mode, &cmd, timeout, MODE_MAX_BYTES).await?;
        serde_json::from_slice(&out)
            .map_err(|_| DesktopError::Host(HostError(format!("{mode} printed no JSON"))))
    }

    /// The hash of the agent's screen; `None` (logged) when it cannot be read.
    pub(super) async fn screen_hash(&self, target: (&str, i32)) -> Option<String> {
        match self.helper_json(target, "hash", &[], OBSERVE_TIMEOUT).await {
            Ok(v) => v["hash"].as_str().map(String::from),
            Err(e) => {
                tracing::warn!(error = %e, "screen hash before an input failed");
                None
            }
        }
    }

    /// Lets the input settle, then adds to `fields` whether the screen changed since `before`
    /// and what has focus. Never fails: an observation that cannot be made says so instead.
    pub(super) async fn observed(
        &self,
        target: (&str, i32),
        before: Option<String>,
        mut fields: Map<String, Value>,
    ) -> InputOutput {
        tokio::time::sleep(SETTLE).await;
        let observation = match self
            .helper_json(target, "observe", &[], OBSERVE_TIMEOUT)
            .await
        {
            Ok(v) => observation_of(before.as_deref(), &v),
            Err(e) => {
                tracing::warn!(error = %e, "observation after an input failed");
                json!({"changed": null, "focused": null, "observation_error": "observe failed"})
            }
        };
        if let Value::Object(o) = observation {
            fields.extend(o);
        }
        InputOutput {
            result: Value::Object(fields).to_string().into_bytes(),
            content_type: CONTENT_TYPE_JSON,
        }
    }

    pub(super) async fn ui_tree(
        &self,
        id: &str,
        display: i32,
    ) -> Result<InputOutput, DesktopError> {
        let (nodes, bytes) = (UI_TREE_MAX_NODES.to_string(), UI_TREE_MAX_BYTES.to_string());
        let argv = ["python3", "-I", "-c", UI_TREE_SCRIPT, &nodes, &bytes];
        let cmd = self.as_agent(id, display, argv);
        let out = self
            .run_tool("ui_tree", &cmd, UI_TREE_TIMEOUT, UI_TREE_MAX_BYTES)
            .await?;
        self.remember_stack(id, &out);
        let Ok(text) = crate::ui_tree::render(&out) else {
            return Err(DesktopError::Host(HostError(
                "ui_tree printed no JSON".into(),
            )));
        };
        Ok(InputOutput {
            result: text.into_bytes(),
            content_type: CONTENT_TYPE_JSON,
        })
    }

    pub(super) async fn screenshot(
        &self,
        id: &str,
        display: i32,
    ) -> Result<InputOutput, DesktopError> {
        let fit = format!("{SCREENSHOT_MAX_WIDTH}x{SCREENSHOT_MAX_HEIGHT}>");
        let argv = ["import", "-window", "root", "-resize", &fit, "png:-"];
        let cmd = self.as_agent(id, display, argv);
        let out = self
            .run_tool("screenshot", &cmd, SCREENSHOT_TIMEOUT, SCREENSHOT_MAX_BYTES)
            .await?;
        if !out.starts_with(PNG_SIGNATURE) {
            return Err(DesktopError::Host(HostError(
                "screenshot printed no PNG".into(),
            )));
        }
        Ok(InputOutput {
            result: out,
            content_type: CONTENT_TYPE_PNG,
        })
    }
}

/// The string `v` with token-like strings redacted, then cut to [`FIELD_MAX_CHARS`] characters
/// (redacted first, so a cut cannot leave half a token); empty unless `v` is a string. A string
/// far longer than the cap is cut before redaction, which bounds the time it takes.
pub(super) fn capped(v: &Value) -> String {
    redact_capped(v.as_str().unwrap_or_default(), FIELD_MAX_CHARS)
        .0
        .chars()
        .take(FIELD_MAX_CHARS)
        .collect()
}

/// The observation from the `observe` helper's JSON: `changed` is null unless both hashes are
/// known, and `focused` keeps only its known fields, capped.
fn observation_of(before: Option<&str>, v: &Value) -> Value {
    let changed = match (before, v["hash"].as_str()) {
        (Some(b), Some(a)) => Value::Bool(a != b),
        _ => Value::Null,
    };
    let focused = v["focused"].as_object().map_or(Value::Null, |f| {
        let mut out = json!({
            "window_title": capped(&f["window_title"]),
            "role": capped(&f["role"]),
            "name": capped(&f["name"]),
        });
        if f.get("value").is_some_and(Value::is_string) {
            out["value"] = Value::String(capped(&f["value"]));
        }
        out
    });
    json!({"changed": changed, "focused": focused})
}
