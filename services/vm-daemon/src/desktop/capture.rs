use std::time::Duration;

use serde_json::{json, Map, Value};

use super::input::{user_name, InputOutput, CONTENT_TYPE_JSON};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, HostError, Limits};
use crate::ui_redact::redact_capped;

pub const UI_TREE_TIMEOUT: Duration = Duration::from_secs(20);
pub const UI_TREE_MAX_NODES: usize = 1_000;
pub const UI_TREE_MAX_BYTES: usize = 256 * 1024;
pub const SCREENSHOT_TIMEOUT: Duration = Duration::from_secs(10);
pub const SCREENSHOT_MAX_WIDTH: u32 = 1_280;
pub const SCREENSHOT_MAX_HEIGHT: u32 = 800;
pub const RESULT_MAX_BYTES: usize = 3 * 1024 * 1024;
pub const SCREENSHOT_MAX_BYTES: usize = RESULT_MAX_BYTES;
const _: () =
    assert!(UI_TREE_MAX_BYTES <= RESULT_MAX_BYTES && SCREENSHOT_MAX_BYTES <= RESULT_MAX_BYTES);
const TOOL_STDERR_MAX_BYTES: usize = 4_096;
const AGENT_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
pub(super) const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
pub const CONTENT_TYPE_PNG: &str = "image/png";
pub(super) const SETTLE: Duration = Duration::from_millis(300);
pub(super) const OBSERVE_TIMEOUT: Duration = Duration::from_secs(5);
pub(super) const MODE_MAX_BYTES: usize = 16 * 1024;
pub(super) const FIELD_MAX_CHARS: usize = 200;

pub(super) const UI_TREE_SCRIPT: &str = include_str!("helper.py");

impl DesktopManager {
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

    pub(super) async fn screen_hash(&self, target: (&str, i32)) -> Option<String> {
        match self.helper_json(target, "hash", &[], OBSERVE_TIMEOUT).await {
            Ok(v) => v["hash"].as_str().map(String::from),
            Err(e) => {
                tracing::warn!(error = %e, "screen hash before an input failed");
                None
            }
        }
    }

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

pub(super) fn capped(v: &Value) -> String {
    redact_capped(v.as_str().unwrap_or_default(), FIELD_MAX_CHARS)
        .0
        .chars()
        .take(FIELD_MAX_CHARS)
        .collect()
}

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
