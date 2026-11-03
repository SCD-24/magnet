//! `ui_tree` and `screenshot` inputs, and the helper runner they share.

use std::time::Duration;

use super::input::{user_name, InputOutput, CONTENT_TYPE_JSON};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, HostError, Limits};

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

/// The `ui_tree` helper, run as the agent user with `python3 -I -c <script> <max-nodes>
/// <max-bytes>`: the visible top-level X windows of `$DISPLAY`, the focused X window, and flat
/// records of the visible, on-screen AT-SPI nodes of the active frame (else the first one),
/// document subtree first, shrunk to fit the byte budget. Prints one JSON object that
/// [`crate::ui_tree::render`] turns into the text result.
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
