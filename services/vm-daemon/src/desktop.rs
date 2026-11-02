//! Per-agent desktops. Each agent gets its own Linux user, a `0700` home with a Chromium
//! profile, and an Xvfb + x11vnc pair running as that user inside its own systemd slice. VNC is
//! reachable only through a `0600` unix socket; no TCP port is ever opened.
//!
//! Isolation between agents on one VM rests on four things: distinct uids (>= 20000, so never a
//! system account), `0700` homes and run directories, a per-service mount namespace that hides
//! every other home (`ProtectHome=tmpfs` + a bind of the agent's own), and `NoNewPrivileges`
//! with no sudo or setuid helpers in the image. X displays are reachable by every uid through
//! abstract sockets, so each Xvfb also requires the agent's own cookie ([`XAUTHORITY_FILE`]).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use tokio::sync::Mutex;

use crate::desktop_ready::{self, SocketProbe, UnixProbe};
use crate::displays::{self, Displays};
use crate::error::DesktopError;
use crate::host::{Cmd, Host, HostError, Limits};
use crate::install::{self, Installer};
use crate::shared::{self, run_ok, VmKind};
use crate::transport::{Transport, EGRESS_PROXY_URL};
use token_verify::input::{EXEC_TIMEOUT_MAX_S, EXEC_TIMEOUT_MIN_S};

/// Lowest uid given to an agent user.
pub const MIN_AGENT_UID: u32 = 20_000;
/// Highest uid given to an agent user.
pub const MAX_AGENT_UID: u32 = 59_999;
/// Length of a ULID string.
const ULID_LEN: usize = 26;
/// Crockford base32 alphabet used by ULIDs.
const ULID_ALPHABET: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// Highest X display number accepted.
const MAX_DISPLAY: i32 = 9_999;
/// Exit status of `systemctl stop` for a unit that is not loaded.
const SYSTEMCTL_NOT_LOADED: i32 = 5;
/// Longest `exec` command, in bytes.
pub const EXEC_COMMAND_MAX_BYTES: usize = 65_536;
/// Bytes of an `exec` command's stdout returned; the rest is dropped and marked truncated.
pub const EXEC_STDOUT_MAX_BYTES: usize = 64 * 1024;
/// Bytes of an `exec` command's stderr returned; the rest is dropped and marked truncated.
pub const EXEC_STDERR_MAX_BYTES: usize = 64 * 1024;
/// Seconds the `exec` unit's `RuntimeMaxSec` allows beyond the daemon's own timeout: a backstop
/// in case the daemon dies before it stops the unit.
const EXEC_UNIT_GRACE_S: i64 = 5;
/// Wall-clock limit of one `ui_tree`.
pub const UI_TREE_TIMEOUT: Duration = Duration::from_secs(20);
/// Most accessibility nodes one `ui_tree` returns.
pub const UI_TREE_MAX_NODES: usize = 1_000;
/// Largest `ui_tree` helper JSON, in bytes; the script shrinks its node budget to fit.
pub const UI_TREE_MAX_BYTES: usize = 256 * 1024;
/// Milliseconds `xdotool type` waits between characters.
const TYPE_DELAY_MS: &str = "5";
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
/// Name of the agent's Xauthority file in its run directory. `desktop-session` writes a fresh
/// MIT-MAGIC-COOKIE-1 there and starts Xvfb with `-auth` on it, so only clients that can read
/// the agent's `0700` run directory (its own uid, and root) may connect to its display.
const XAUTHORITY_FILE: &str = "Xauthority";
/// `PATH` of the helpers run as an agent user (their environment is cleared).
const AGENT_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
/// Signature every PNG starts with.
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
/// Media type of `exec` and `ui_tree` results (a `ui_tree` result is plain text).
pub const CONTENT_TYPE_JSON: &str = "application/json";
/// Media type of `screenshot` results.
pub const CONTENT_TYPE_PNG: &str = "image/png";

/// The `ui_tree` helper, run as the agent user with `python3 -I -c <script> <max-nodes>
/// <max-bytes>`: the visible top-level X windows of `$DISPLAY`, the focused X window, and flat
/// records of the visible, on-screen AT-SPI nodes of the active frame (else the first one),
/// document subtree first, shrunk to fit the byte budget. Prints one JSON object that
/// [`crate::ui_tree::render`] turns into the text result.
const UI_TREE_SCRIPT: &str = r#"
import json, sys
max_nodes, max_bytes = int(sys.argv[1]), int(sys.argv[2])
VISIT_FACTOR, TEXT_CHARS = 4, 400
sys.setrecursionlimit(max_nodes * VISIT_FACTOR + 100)
from Xlib import X, display as xdisplay
d = xdisplay.Display()
screen = d.screen()
root = screen.root
def title(w):
    try:
        n = w.get_wm_name()
    except Exception:
        return ""
    if isinstance(n, bytes):
        return n.decode("utf-8", "replace")
    return n or ""
windows = []
for w in root.query_tree().children:
    try:
        if w.get_attributes().map_state != X.IsViewable:
            continue
        g = w.get_geometry()
    except Exception:
        continue
    windows.append({"id": w.id, "name": title(w), "x": g.x, "y": g.y, "width": g.width, "height": g.height})
focused = getattr(d.get_input_focus().focus, "id", None)
DOCS = {"document web", "document frame"}
INTERACTIVE = {"push button", "toggle button", "link", "check box", "radio button", "entry",
               "password text", "combo box", "list item", "page tab", "slider", "spin button",
               "menu item", "check menu item", "radio menu item", "menu", "text"}
LEAVES = INTERACTIVE - {"combo box", "list item", "menu"}
STATIC = {"label", "static", "heading", "paragraph", "caption"}
def collect():
    import pyatspi
    pages, chrome, visited = [], [], [0]
    def states(st):
        names = (("focused", pyatspi.STATE_FOCUSED), ("checked", pyatspi.STATE_CHECKED),
                 ("selected", pyatspi.STATE_SELECTED), ("expanded", pyatspi.STATE_EXPANDED))
        out = [n for n, s in names if st.contains(s)]
        return out + ([] if st.contains(pyatspi.STATE_ENABLED) else ["disabled"])
    def value(acc):
        try:
            t = acc.queryText()
            return t.getText(0, min(t.characterCount, TEXT_CHARS))
        except Exception:
            pass
        try:
            return str(acc.queryValue().currentValue)
        except Exception:
            return None
    def on_screen(e):
        return e.width > 0 and e.height > 0 and e.x + e.width > 0 and e.y + e.height > 0 \
            and e.x < screen.width_in_pixels and e.y < screen.height_in_pixels
    def probe(acc):
        try:
            st = acc.getState()
            if not (st.contains(pyatspi.STATE_SHOWING) and st.contains(pyatspi.STATE_VISIBLE)):
                return None
            return st, acc.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
        except Exception:
            return None
    def record(acc, role, e, st, page):
        rec = {"role": role, "name": (acc.name or "")[:TEXT_CHARS], "bounds": [e.x, e.y, e.width, e.height], "page": page}
        if role in STATIC:
            rec["text"] = True
            rec["name"] = rec["name"] or (value(acc) or "")[:TEXT_CHARS]
            return rec
        v = value(acc)
        if v and v != rec["name"]:
            rec["value"] = v[:TEXT_CHARS]
        rec["states"] = states(st)
        return rec
    def visit(acc, page):
        visited[0] += 1
        if visited[0] > max_nodes * VISIT_FACTOR:
            return
        probed = probe(acc)
        if probed is None:
            return
        st, e = probed
        role = acc.getRoleName()
        page = page or role in DOCS
        if on_screen(e) and (role in INTERACTIVE or role in STATIC):
            (pages if page else chrome).append(record(acc, role, e, st, page))
        if role in LEAVES:
            return
        for i in range(acc.childCount):
            c = acc.getChildAtIndex(i)
            if c is not None:
                visit(c, page)
    frames = [f for app in pyatspi.Registry.getDesktop(0) if app for f in app if f]
    active = [f for f in frames if f.getState().contains(pyatspi.STATE_ACTIVE)] or frames[:1]
    if active:
        visit(active[0], False)
    return pages + chrome
records, error = [], None
try:
    records = collect()
except Exception as e:
    error = str(e)[:200]
limit = max_nodes
while True:
    result = {"windows": windows, "focused_window": focused, "records": records[:limit], "dropped": max(len(records) - limit, 0)}
    if error:
        result["accessibility_error"] = error
    out = json.dumps(result)
    if len(out) <= max_bytes:
        break
    if limit == 0:
        result.update(windows=[], records=[], dropped=len(records))
        out = json.dumps(result)
        break
    limit = min(limit, len(records)) // 2
print(out)
"#;

/// Paths and limits of the desktops; the defaults match the VM image.
#[derive(Debug, Clone)]
pub struct DesktopConfig {
    /// Parent of the agent homes.
    pub home_root: String,
    /// Parent of the per-agent run directories holding the VNC sockets.
    pub run_root: String,
    /// The image's session launcher (`desktop-session <display> <socket>`).
    pub session_bin: String,
    /// `MemoryMax` of an agent slice.
    pub memory_max: String,
    /// `CPUQuota` of an agent slice.
    pub cpu_quota: String,
    /// `TasksMax` of an agent slice.
    pub tasks_max: u32,
    /// How the daemon reaches the platform; only `Vsock` gives desktops loopback IP.
    pub transport: Transport,
    /// How long `ensure` waits for the VNC socket to accept a connection. The default is
    /// `VM_DAEMON_DESKTOP_READY_SECS` seconds (at least 1; 20 when unset or invalid).
    pub ready_timeout: Duration,
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            home_root: "/home".into(),
            run_root: "/run/magnet".into(),
            session_bin: "/usr/local/libexec/magnet/desktop-session".into(),
            memory_max: "2G".into(),
            cpu_quota: "200%".into(),
            tasks_max: 512,
            transport: Transport::Tcp,
            ready_timeout: desktop_ready::ready_timeout(
                std::env::var(desktop_ready::READY_SECS_ENV).ok().as_deref(),
            ),
        }
    }
}

/// What to bring up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopRequest {
    /// The agent (ULID).
    pub agent_id: String,
    /// Kind of the VM the daemon runs in.
    pub kind: VmKind,
    /// Whether the user opted agents into `/shared`.
    pub shared_enabled: bool,
    /// X display number allocated by the Computer Runtime.
    pub display: i32,
}

/// A running desktop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopInfo {
    /// Linux user the desktop runs as.
    pub user: String,
    /// X display number.
    pub display: i32,
    /// Absolute path of the `0600` VNC unix socket.
    pub vnc_socket: String,
}

/// Brings per-agent desktops up and down.
pub struct DesktopManager {
    host: Arc<dyn Host>,
    cfg: DesktopConfig,
    // Serialises mutations: useradd, group edits and unit starts must not interleave. Holds
    // whether `displays` was rebuilt from the running units (they outlive a daemon restart).
    lock: Mutex<bool>,
    /// Agents (lowercase ids) whose input lock the user holds; their `AgentInput` is refused.
    held_by_user: StdMutex<HashSet<String>>,
    /// Display of each agent's running desktop; `AgentInput` must name it.
    displays: Displays,
    /// How `ensure` finds out that the VNC socket accepts connections.
    probe: Arc<dyn SocketProbe>,
    /// Source of start tokens: each unit start takes the next one.
    start_counter: AtomicU64,
    /// Token of the start behind each agent's current unit (lowercase id); dropped on stop. A cap
    /// stops the unit only while the token it holds is still the recorded one.
    start_tokens: StdMutex<HashMap<String, u64>>,
    /// Agents (lowercase ids) whose last `ensure` gave them `/shared`; their `exec` may write it.
    shared_agents: StdMutex<HashSet<String>>,
    /// Source of the per-run `exec` unit names.
    exec_counter: AtomicU64,
    /// Runs `install` inputs as root, one at a time.
    installer: Installer,
}

/// What one agent input returned: empty for the xdotool kinds.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InputOutput {
    /// Output of `exec`, `ui_tree` or `screenshot`.
    pub result: Vec<u8>,
    /// Media type of `result`; empty when `result` is.
    pub content_type: &'static str,
}

/// A validated agent input.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Action {
    /// One `xdotool` invocation with these arguments.
    Xdotool(Vec<String>),
    /// `sh -c <command>` as the agent, killed after `timeout_s` seconds.
    Exec { command: String, timeout_s: i64 },
    /// The windows and accessibility tree of the agent's desktop.
    UiTree,
    /// A PNG of the agent's display.
    Screenshot,
    /// `apt-get install` of these validated package names, as root.
    Install(Vec<String>),
}

pub(crate) fn is_ulid(s: &str) -> bool {
    s.len() == ULID_LEN
        && s.chars().all(|c| ULID_ALPHABET.contains(c))
        && s.starts_with(|c: char| ('0'..='7').contains(&c))
}

fn validate_agent(agent_id: &str) -> Result<String, DesktopError> {
    if is_ulid(agent_id) {
        Ok(agent_id.to_ascii_lowercase())
    } else {
        Err(DesktopError::InvalidArgument(
            "agent_id must be a ULID".into(),
        ))
    }
}

/// Linux user of an agent: `agent-<ulid>` is exactly 32 characters, the `useradd` limit.
#[must_use]
pub fn user_name(lower_id: &str) -> String {
    format!("agent-{lower_id}")
}

/// The agent id (uppercase ULID) behind a Linux user name made by [`user_name`]; `None` for any
/// other user.
#[must_use]
pub fn agent_id_of_user(user: &str) -> Option<String> {
    let id = user.strip_prefix("agent-")?.to_ascii_uppercase();
    is_ulid(&id).then_some(id)
}

fn service_name(lower_id: &str) -> String {
    format!("magnet-desktop-{lower_id}.service")
}

// A dash in a slice name means nesting, so the slice avoids dashes in its leaf.
fn slice_name(lower_id: &str) -> String {
    format!("magnet_agent_{lower_id}.slice")
}

fn bad_input(m: &str) -> DesktopError {
    DesktopError::InvalidArgument(m.to_string())
}

fn is_int(s: &str) -> bool {
    !s.is_empty() && s.len() <= 5 && s.chars().all(|c| c.is_ascii_digit())
}

fn is_button(s: &str) -> bool {
    matches!(s, "1" | "2" | "3")
}

/// Whether `combo` is a non-empty key combination of at most 64 letters, digits, `_` and `+`.
fn is_key_combo(combo: &str) -> bool {
    !combo.is_empty()
        && combo.len() <= 64
        && combo
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '+')
}

/// The `xdotool` argv for a click of button `b`, optionally at `x y`.
fn click_args(b: &str, at: &[&str]) -> Result<Vec<String>, DesktopError> {
    let argv: &[&str] = match at {
        [] => &["click", b],
        [x, y] if is_int(x) && is_int(y) => &["mousemove", x, y, "click", b],
        _ => return Err(bad_input("malformed input arguments")),
    };
    Ok(argv.iter().map(|s| (*s).to_string()).collect())
}

/// The `xdotool` argv for one scroll direction (wheel buttons 4 to 7).
fn scroll_args(dir: &str) -> Result<Vec<String>, DesktopError> {
    let button = match dir {
        "up" => "4",
        "down" => "5",
        "left" => "6",
        "right" => "7",
        _ => return Err(bad_input("malformed input arguments")),
    };
    Ok(vec!["click".to_string(), button.to_string()])
}

/// The `xdotool` argv for one input action; the action is validated, never interpreted by a
/// shell.
fn xdotool_args(kind: &str, args: &[String]) -> Result<Vec<String>, DesktopError> {
    let a: Vec<&str> = args.iter().map(String::as_str).collect();
    let words = |v: &[&str]| v.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
    match (kind, a.as_slice()) {
        ("move", [x, y]) if is_int(x) && is_int(y) => Ok(words(&["mousemove", x, y])),
        ("click", [b, rest @ ..]) if is_button(b) => click_args(b, rest),
        ("scroll", [dir]) => scroll_args(dir),
        ("type", [text]) if !text.is_empty() && text.len() <= 4_096 => {
            Ok(words(&["type", "--delay", TYPE_DELAY_MS, "--", text]))
        }
        ("key", [combo]) if is_key_combo(combo) => Ok(words(&["key", "--", combo])),
        ("move" | "click" | "scroll" | "type" | "key", _) => {
            Err(bad_input("malformed input arguments"))
        }
        _ => Err(bad_input(
            "kind must be move, click, scroll, type, key, exec, ui_tree, screenshot or install",
        )),
    }
}

/// Validates one agent input; the values are checked again here, never trusted from the token.
fn action_of(kind: &str, args: &[String]) -> Result<Action, DesktopError> {
    match (kind, args) {
        ("exec", [command, timeout]) => {
            let command_ok = !command.is_empty()
                && command.len() <= EXEC_COMMAND_MAX_BYTES
                && !command.contains('\0');
            let timeout_s = timeout
                .chars()
                .all(|c| c.is_ascii_digit())
                .then(|| timeout.parse::<i64>().ok())
                .flatten()
                .filter(|t| (EXEC_TIMEOUT_MIN_S..=EXEC_TIMEOUT_MAX_S).contains(t));
            match timeout_s {
                Some(timeout_s) if command_ok => Ok(Action::Exec {
                    command: command.clone(),
                    timeout_s,
                }),
                _ => Err(bad_input("malformed input arguments")),
            }
        }
        ("ui_tree", []) => Ok(Action::UiTree),
        ("screenshot", []) => Ok(Action::Screenshot),
        ("install", _) => install::parse(args).map(Action::Install),
        ("exec" | "ui_tree" | "screenshot", _) => Err(bad_input("malformed input arguments")),
        _ => xdotool_args(kind, args).map(Action::Xdotool),
    }
}

/// The JSON result of an `exec`.
fn exec_result(out: &crate::host::Limited) -> Vec<u8> {
    serde_json::json!({
        "exit_code": out.status,
        "stdout": String::from_utf8_lossy(&out.stdout),
        "stderr": String::from_utf8_lossy(&out.stderr),
        "stdout_truncated": out.stdout_truncated,
        "stderr_truncated": out.stderr_truncated,
        "timed_out": out.timed_out,
    })
    .to_string()
    .into_bytes()
}

impl DesktopManager {
    /// A manager acting through `host`.
    #[must_use]
    pub fn new(host: Arc<dyn Host>, cfg: DesktopConfig) -> Self {
        Self::with_probe(host, cfg, Arc::new(UnixProbe))
    }

    /// Like [`Self::new`], with `probe` deciding whether the VNC socket accepts connections.
    #[must_use]
    pub fn with_probe(
        host: Arc<dyn Host>,
        cfg: DesktopConfig,
        probe: Arc<dyn SocketProbe>,
    ) -> Self {
        let installer = Installer::new(host.clone());
        Self {
            host,
            cfg,
            lock: Mutex::new(false),
            held_by_user: StdMutex::new(HashSet::new()),
            displays: Displays::default(),
            probe,
            start_counter: AtomicU64::new(0),
            start_tokens: StdMutex::new(HashMap::new()),
            shared_agents: StdMutex::new(HashSet::new()),
            exec_counter: AtomicU64::new(0),
            installer,
        }
    }

    /// The installer behind `install` inputs; package reinstalls share its single-install guard.
    pub(crate) fn installer(&self) -> &Installer {
        &self.installer
    }

    /// Records who holds the agent's input lock. Idempotent.
    ///
    /// # Panics
    /// Only if the gate mutex is poisoned.
    pub fn set_control(&self, agent_id: &str, held_by_user: bool) -> Result<(), DesktopError> {
        let id = validate_agent(agent_id)?;
        let mut held = self.held_by_user.lock().unwrap();
        if held_by_user {
            held.insert(id);
        } else {
            held.remove(&id);
        }
        Ok(())
    }

    /// Whether the user holds the agent's input lock.
    ///
    /// # Panics
    /// Only if the gate mutex is poisoned.
    pub fn is_held_by_user(&self, agent_id: &str) -> Result<bool, DesktopError> {
        let id = validate_agent(agent_id)?;
        Ok(self.held_by_user.lock().unwrap().contains(&id))
    }

    /// Performs one agent input action as the agent's user: `xdotool` for the input kinds,
    /// `sh -c` in a sandboxed unit for `exec`, and the `ui_tree` / `screenshot` helpers on the
    /// agent's own display. Refused with [`DesktopError::ControlHeldByUser`], before anything
    /// runs, while the user holds the lock, and with [`DesktopError::DisplayMismatch`] unless
    /// `display` is the one [`Self::ensure`] recorded for the agent's running desktop.
    ///
    /// # Errors
    /// On an invalid agent, display or action, a display that is not the agent's, or while the
    /// user holds control.
    ///
    /// # Panics
    /// If the control-state mutex is poisoned.
    pub async fn agent_input(
        &self,
        agent_id: &str,
        display: i32,
        kind: &str,
        args: &[String],
    ) -> Result<InputOutput, DesktopError> {
        let id = validate_agent(agent_id)?;
        if !(1..=MAX_DISPLAY).contains(&display) {
            return Err(DesktopError::InvalidArgument(format!(
                "display must be 1..={MAX_DISPLAY}"
            )));
        }
        let action = action_of(kind, args)?;
        if self.displays.of(&id) != Some(display) {
            tracing::warn!(user = %user_name(&id), "display_mismatch: agent input refused");
            return Err(DesktopError::DisplayMismatch);
        }
        if self.held_by_user.lock().unwrap().contains(&id) {
            tracing::warn!(
                user = %user_name(&id),
                kind,
                "control_held_by_user: agent input refused while the user holds the lock"
            );
            return Err(DesktopError::ControlHeldByUser);
        }
        let xdo_args = match action {
            Action::Xdotool(xdo_args) => xdo_args,
            Action::Exec { command, timeout_s } => {
                return self.exec(&id, display, &command, timeout_s).await;
            }
            Action::UiTree => return self.ui_tree(&id, display).await,
            Action::Screenshot => return self.screenshot(&id, display).await,
            Action::Install(packages) => return self.installer.install(&packages).await,
        };
        let mut cmd_args: Vec<String> = vec![
            "-u".into(),
            user_name(&id),
            "--".into(),
            "env".into(),
            format!("DISPLAY=:{display}"),
            format!("XAUTHORITY={}", self.xauthority(&user_name(&id))),
            "xdotool".into(),
        ];
        cmd_args.extend(xdo_args);
        run_ok(self.host.as_ref(), &Cmd::new("runuser", cmd_args)).await?;
        Ok(InputOutput::default())
    }

    /// Runs `sh -c <command>` as the agent in a transient unit with the desktop's sandbox, in
    /// its home and on its display. At the timeout the `systemd-run` client's process group is
    /// killed and the unit is stopped, which kills everything the command started.
    async fn exec(
        &self,
        id: &str,
        display: i32,
        command: &str,
        timeout_s: i64,
    ) -> Result<InputOutput, DesktopError> {
        let n = self.exec_counter.fetch_add(1, Ordering::SeqCst) + 1;
        let unit = format!("magnet-exec-{id}-{n}");
        let shared = self.shared_agents.lock().unwrap().contains(id);
        let cmd = self.exec_unit(id, &unit, display, command, timeout_s, shared);
        let limits = Limits {
            timeout: Duration::from_secs(timeout_s.unsigned_abs()),
            max_stdout: EXEC_STDOUT_MAX_BYTES,
            max_stderr: EXEC_STDERR_MAX_BYTES,
        };
        let out = self.host.run_limited(&cmd, &limits).await?;
        if out.timed_out {
            let unit = format!("{unit}.service");
            tracing::warn!(user = %user_name(id), unit, timeout_s, "exec timed out");
            let stop = Cmd::new("systemctl", ["stop", unit.as_str()]);
            if let Err(e) = run_ok(self.host.as_ref(), &stop).await {
                tracing::error!(unit, error = %e, "cannot stop the timed-out exec unit");
            }
        }
        Ok(InputOutput {
            result: exec_result(&out),
            content_type: CONTENT_TYPE_JSON,
        })
    }

    /// The `systemd-run` invocation of one `exec`. Public for the tests that pin its sandbox.
    #[must_use]
    pub fn exec_unit(
        &self,
        id: &str,
        unit: &str,
        display: i32,
        command: &str,
        timeout_s: i64,
        shared: bool,
    ) -> Cmd {
        let user = user_name(id);
        let mut args: Vec<String> = vec![
            format!("--unit={unit}"),
            format!("--slice={}", slice_name(id)),
            format!("--uid={user}"),
            format!("--gid={user}"),
            "--collect".into(),
            "--quiet".into(),
            "--wait".into(),
            "--pipe".into(),
            format!("--working-directory={}", self.home(&user)),
        ];
        let props = self.sandbox_props(&user, shared).into_iter().chain([
            format!("RuntimeMaxSec={}", timeout_s + EXEC_UNIT_GRACE_S),
            format!("Environment=DISPLAY=:{display}"),
        ]);
        for p in props {
            args.push("--property".into());
            args.push(p);
        }
        args.extend(["--".into(), "/bin/sh".into(), "-c".into(), command.into()]);
        Cmd::new("systemd-run", args)
    }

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

    async fn ui_tree(&self, id: &str, display: i32) -> Result<InputOutput, DesktopError> {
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

    async fn screenshot(&self, id: &str, display: i32) -> Result<InputOutput, DesktopError> {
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

    fn home(&self, user: &str) -> String {
        format!("{}/{user}", self.cfg.home_root)
    }

    fn run_dir(&self, user: &str) -> String {
        format!("{}/{user}", self.cfg.run_root)
    }

    /// The agent's Xauthority file (see [`XAUTHORITY_FILE`]).
    fn xauthority(&self, user: &str) -> String {
        format!("{}/{XAUTHORITY_FILE}", self.run_dir(user))
    }

    fn socket(&self, user: &str) -> String {
        format!("{}/vnc.sock", self.run_dir(user))
    }

    /// Path of the agent's VNC unix socket (it exists only while the desktop runs).
    pub fn vnc_socket(&self, agent_id: &str) -> Result<String, DesktopError> {
        let id = validate_agent(agent_id)?;
        Ok(self.socket(&user_name(&id)))
    }

    /// Makes the agent's desktop exist and run. Idempotent: a running desktop is left alone and
    /// keeps the display it started on (read from its unit when the daemon restarted under it).
    /// A display another agent's desktop runs on is refused ([`DesktopError::DisplayMismatch`]);
    /// the first call after a daemon start reads every running desktop's display from systemd,
    /// and fails (nothing started) when it cannot. Returns once the VNC socket accepts a
    /// connection; when it does not within `ready_timeout`, the socket is tried once more under
    /// the lock, and if it still does not answer a desktop this call started (and no later call
    /// replaced) is stopped and the call fails.
    pub async fn ensure(&self, req: &DesktopRequest) -> Result<DesktopInfo, DesktopError> {
        let (info, token) = self.bring_up(req).await?;
        self.await_ready(req, &info, token).await?;
        Ok(info)
    }

    /// Everything of `ensure` that mutates the host, under the lock. The lock is released before
    /// the socket wait so that a slow desktop does not hold up other agents' ensures; a second
    /// `ensure` of the same agent then finds the unit active and does not start it again.
    /// The token is `Some` when this call started the unit: it identifies that start.
    async fn bring_up(
        &self,
        req: &DesktopRequest,
    ) -> Result<(DesktopInfo, Option<u64>), DesktopError> {
        let id = validate_agent(&req.agent_id)?;
        if !(1..=MAX_DISPLAY).contains(&req.display) {
            return Err(DesktopError::InvalidArgument(format!(
                "display must be 1..={MAX_DISPLAY}"
            )));
        }
        let user = user_name(&id);
        let host = self.host.as_ref();
        let shared = shared::allowed(req.kind, req.shared_enabled);
        let mut rebuilt = self.lock.lock().await;
        if !*rebuilt {
            for (agent, display) in displays::running(host, &self.cfg.session_bin).await? {
                self.displays.record(&agent, display);
            }
            *rebuilt = true;
        }
        if self.displays.taken_by_other(req.display, &id) {
            tracing::warn!(user = %user, "display_mismatch: the display is another agent's");
            return Err(DesktopError::DisplayMismatch);
        }

        shared::provision(host, shared).await?;
        self.ensure_user(&user).await?;
        self.ensure_dirs(&user).await?;
        shared::set_membership(host, &user, shared).await?;
        self.record_shared(&id, shared);
        let started = self.start(&id, &user, req.display, shared).await?;
        let token = started.then(|| self.next_token(&id));
        let display = if started {
            req.display
        } else {
            self.running_display(&id).await?
        };
        self.displays.record(&id, display);

        let info = DesktopInfo {
            vnc_socket: self.socket(&user),
            user,
            display,
        };
        Ok((info, token))
    }

    /// Records whether the agent's `exec` units may write `/shared`.
    fn record_shared(&self, id: &str, shared: bool) {
        let mut shared_agents = self.shared_agents.lock().unwrap();
        if shared {
            shared_agents.insert(id.into());
        } else {
            shared_agents.remove(id);
        }
    }

    /// Records a new start of the agent's unit and returns its token. Called under the lock.
    fn next_token(&self, id: &str) -> u64 {
        let token = self.start_counter.fetch_add(1, Ordering::SeqCst) + 1;
        self.start_tokens.lock().unwrap().insert(id.into(), token);
        token
    }

    /// Waits for the desktop's VNC socket; at the cap, see [`Self::cap_reached`].
    async fn await_ready(
        &self,
        req: &DesktopRequest,
        info: &DesktopInfo,
        token: Option<u64>,
    ) -> Result<(), DesktopError> {
        let cap = self.cfg.ready_timeout;
        let waited = desktop_ready::wait_ready(self.probe.as_ref(), &info.vnc_socket, cap).await;
        let agent = &req.agent_id;
        if let Some(waited) = waited {
            let elapsed_ms = u64::try_from(waited.as_millis()).unwrap_or(u64::MAX);
            tracing::info!(agent = %agent, elapsed_ms, "desktop ready");
            return Ok(());
        }
        tracing::warn!(agent = %agent, cap_secs = cap.as_secs(), started = token.is_some(), "desktop_not_ready");
        if self.cap_reached(agent, info, token).await {
            return Ok(());
        }
        Err(DesktopError::Host(HostError(format!(
            "desktop_not_ready: no VNC socket within {}s",
            cap.as_secs()
        ))))
    }

    /// The cap fired. Under the lock, so no other ensure or stop interleaves, tries the socket
    /// once more and returns whether it answered (nothing is stopped then). Otherwise stops the
    /// unit only if `token` is still the start recorded for the agent: a unit another call
    /// started, or none (stopped meanwhile), is left alone.
    async fn cap_reached(&self, agent: &str, info: &DesktopInfo, token: Option<u64>) -> bool {
        let _guard = self.lock.lock().await;
        if self.probe.accepts(&info.vnc_socket).await {
            return true;
        }
        let id = agent.to_ascii_lowercase();
        let current = self.start_tokens.lock().unwrap().get(&id).copied();
        if token.is_some() && token == current {
            if let Err(e) = self.stop_locked(&id).await {
                tracing::error!(agent = %agent, error = %e, "cannot stop the desktop that never became ready");
            }
        }
        false
    }

    /// The display of the agent's already running desktop: the recorded one, else (the daemon
    /// restarted under it) the one in its unit's command line.
    async fn running_display(&self, id: &str) -> Result<i32, DesktopError> {
        if let Some(display) = self.displays.of(id) {
            return Ok(display);
        }
        let unit = service_name(id);
        let show = ["show", "--property=ExecStart", "--value", &unit];
        let out = self.host.run(&Cmd::new("systemctl", show)).await?;
        match displays::from_exec_start(&out.stdout, &self.cfg.session_bin) {
            Some(display) if out.ok() && self.displays.owner(display).is_none() => Ok(display),
            _ => Err(DesktopError::Policy(
                "cannot tell the display of the running desktop".into(),
            )),
        }
    }

    /// Stops the agent's desktop and removes its VNC socket; the user and home stay.
    /// Idempotent: a desktop that is not running is already stopped. The desktop keeps its
    /// display binding unless the stop succeeded.
    pub async fn stop(&self, agent_id: &str) -> Result<(), DesktopError> {
        let id = validate_agent(agent_id)?;
        let _guard = self.lock.lock().await;
        self.stop_locked(&id).await
    }

    /// [`Self::stop`] for a validated lowercase id, with the manager lock held by the caller.
    async fn stop_locked(&self, id: &str) -> Result<(), DesktopError> {
        let user = user_name(id);
        let stop = Cmd::new("systemctl", ["stop", &service_name(id)]);
        let out = self.host.run(&stop).await?;
        // Not loaded is the goal state too.
        if !out.ok() && out.status != SYSTEMCTL_NOT_LOADED {
            return Err(DesktopError::CommandFailed {
                cmd: stop.line(),
                status: out.status,
            });
        }
        self.displays.forget(id);
        self.start_tokens.lock().unwrap().remove(id);
        run_ok(
            self.host.as_ref(),
            &Cmd::new("rm", ["--force", &self.socket(&user)]),
        )
        .await
    }

    /// Creates the user if missing and checks its uid is in the agent range.
    async fn ensure_user(&self, user: &str) -> Result<(), DesktopError> {
        let host = self.host.as_ref();
        let mut uid = self.uid_of(user).await?;
        if uid.is_none() {
            run_ok(
                host,
                &Cmd::new(
                    "useradd",
                    [
                        "--create-home",
                        "--home-dir",
                        &self.home(user),
                        "--shell",
                        "/usr/sbin/nologin",
                        "--user-group",
                        "-K",
                        &format!("UID_MIN={MIN_AGENT_UID}"),
                        "-K",
                        &format!("UID_MAX={MAX_AGENT_UID}"),
                        user,
                    ],
                ),
            )
            .await?;
            uid = self.uid_of(user).await?;
        }
        match uid {
            Some(u) if (MIN_AGENT_UID..=MAX_AGENT_UID).contains(&u) => Ok(()),
            Some(u) => Err(DesktopError::Policy(format!(
                "{user} has uid {u}, outside {MIN_AGENT_UID}..={MAX_AGENT_UID}"
            ))),
            None => Err(DesktopError::Policy(format!("{user} was not created"))),
        }
    }

    async fn uid_of(&self, user: &str) -> Result<Option<u32>, DesktopError> {
        let out = self.host.run(&Cmd::new("id", ["-u", user])).await?;
        Ok(out.ok().then(|| out.stdout.trim().parse().ok()).flatten())
    }

    /// Home `0700`, Chromium profile, and the run directory for the VNC socket.
    async fn ensure_dirs(&self, user: &str) -> Result<(), DesktopError> {
        let host = self.host.as_ref();
        let home = self.home(user);
        let owner = format!("{user}:{user}");
        run_ok(host, &Cmd::new("chown", [owner.as_str(), &home])).await?;
        run_ok(host, &Cmd::new("chmod", ["0700", &home])).await?;
        for dir in [
            format!("{home}/.config"),
            format!("{home}/.config/chromium-profile"),
        ] {
            run_ok(
                host,
                &Cmd::new(
                    "install",
                    ["-d", "-m", "0700", "-o", user, "-g", user, &dir],
                ),
            )
            .await?;
        }
        // Agents may traverse the parent (to reach their own directory) but not list it.
        run_ok(
            host,
            &Cmd::new(
                "install",
                [
                    "-d",
                    "-m",
                    "0711",
                    "-o",
                    "root",
                    "-g",
                    "root",
                    &self.cfg.run_root,
                ],
            ),
        )
        .await?;
        run_ok(
            host,
            &Cmd::new(
                "install",
                [
                    "-d",
                    "-m",
                    "0700",
                    "-o",
                    user,
                    "-g",
                    user,
                    &self.run_dir(user),
                ],
            ),
        )
        .await
    }

    /// Starts the sandboxed Xvfb + x11vnc service in the agent's slice unless it already runs;
    /// returns whether it started it.
    async fn start(
        &self,
        id: &str,
        user: &str,
        display: i32,
        shared: bool,
    ) -> Result<bool, DesktopError> {
        let host = self.host.as_ref();
        let unit = service_name(id);
        let active = host
            .run(&Cmd::new("systemctl", ["is-active", "--quiet", &unit]))
            .await?;
        if active.ok() {
            return Ok(false);
        }
        let socket = self.socket(user);
        // A stale socket from a crashed session would make x11vnc fail to bind.
        run_ok(host, &Cmd::new("rm", ["--force", &socket])).await?;
        run_ok(host, &self.systemd_run(id, user, display, shared)).await?;
        Ok(true)
    }

    /// The `systemd-run` invocation that starts the desktop. Public for the tests that pin
    /// its sandboxing properties.
    #[must_use]
    pub fn systemd_run(&self, id: &str, user: &str, display: i32, shared: bool) -> Cmd {
        let mut args: Vec<String> = vec![
            format!("--unit={}", service_name(id).trim_end_matches(".service")),
            format!("--slice={}", slice_name(id)),
            format!("--uid={user}"),
            format!("--gid={user}"),
            "--collect".into(),
            "--quiet".into(),
        ];
        let props = self
            .sandbox_props(user, shared)
            .into_iter()
            .chain(["Restart=on-failure".to_string()]);
        for p in props {
            args.push("--property".into());
            args.push(p);
        }
        args.extend([
            "--".into(),
            self.cfg.session_bin.clone(),
            display.to_string(),
            self.socket(user),
        ]);
        Cmd::new("systemd-run", args)
    }

    /// Sandbox, limits and network rules shared by an agent's desktop unit and its `exec` units.
    fn sandbox_props(&self, user: &str, shared: bool) -> Vec<String> {
        let home = self.home(user);
        let run_dir = self.run_dir(user);
        let mut writable = format!("{home} {run_dir}");
        if shared {
            writable.push(' ');
            writable.push_str(shared::SHARED_PATH);
        }
        let props = [
            "NoNewPrivileges=yes".to_string(),
            "PrivateTmp=yes".to_string(),
            "PrivateDevices=yes".to_string(),
            "ProtectSystem=strict".to_string(),
            "ProtectHome=tmpfs".to_string(),
            format!("BindPaths={home}"),
            format!("ReadWritePaths={writable}"),
            "ProtectKernelTunables=yes".to_string(),
            "ProtectControlGroups=yes".to_string(),
            "RestrictSUIDSGID=yes".to_string(),
            self.address_families(),
            "UMask=0077".to_string(),
            format!("MemoryMax={}", self.cfg.memory_max),
            format!("CPUQuota={}", self.cfg.cpu_quota),
            format!("TasksMax={}", self.cfg.tasks_max),
            format!("Environment=HOME={home}"),
            // The session script creates the cookie here; exec units connect with it.
            format!("Environment=XAUTHORITY={}", self.xauthority(user)),
        ];
        props.into_iter().chain(self.network_props()).collect()
    }

    /// `RestrictAddressFamilies` of the unit: IP families only where the egress relay exists.
    fn address_families(&self) -> String {
        match self.cfg.transport {
            Transport::Tcp => "RestrictAddressFamilies=AF_UNIX".to_string(),
            Transport::Vsock => "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6".to_string(),
        }
    }

    /// Network rules that apply on the vsock transport only. On tcp the guest has a NIC and the
    /// IP properties rely on cgroup-BPF, so desktops stay AF_UNIX-only instead.
    fn network_props(&self) -> Vec<String> {
        if self.cfg.transport != Transport::Vsock {
            return Vec::new();
        }
        vec![
            // IP reaches loopback only: the egress relay listens there. Chromium is launched with
            // --proxy-server=http://127.0.0.1:3128 (agent-vm/desktop-session.sh) to reach it.
            "IPAddressDeny=any".to_string(),
            "IPAddressAllow=localhost".to_string(),
            // Never binds an IP socket (IPv4/IPv6), so it cannot take 127.0.0.1:3128; unix
            // sockets (its VNC socket) still bind.
            "SocketBindDeny=any".to_string(),
            // Proxy env points at the relay (see above).
            format!("Environment=HTTP_PROXY={EGRESS_PROXY_URL} HTTPS_PROXY={EGRESS_PROXY_URL} http_proxy={EGRESS_PROXY_URL} https_proxy={EGRESS_PROXY_URL} NO_PROXY="),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop_ready::fake::FakeProbe;
    use crate::host::{FakeHost, LimitedReply};

    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const USER: &str = "agent-01arz3ndektsv4rrffq69g5faw";
    /// Cap of every test manager: independent of `VM_DAEMON_DESKTOP_READY_SECS`.
    const TEST_CAP: Duration = Duration::from_secs(1);
    /// Connects a never-answering socket costs before the cap: one per 200 ms pause, plus one.
    const CAP_POLLS: usize = 6;

    fn req(kind: VmKind, shared_enabled: bool) -> DesktopRequest {
        DesktopRequest {
            agent_id: AGENT.into(),
            kind,
            shared_enabled,
            display: 3,
        }
    }

    fn manager(host: &Arc<FakeHost>) -> DesktopManager {
        manager_with(host, FakeProbe::ready_after(0))
    }

    fn manager_with(host: &Arc<FakeHost>, probe: Arc<FakeProbe>) -> DesktopManager {
        let cfg = DesktopConfig {
            ready_timeout: TEST_CAP,
            ..DesktopConfig::default()
        };
        DesktopManager::with_probe(host.clone(), cfg, probe)
    }

    /// A host where the user does not exist until `useradd` ran, then has uid 20001.
    fn fresh_host() -> Arc<FakeHost> {
        let host = Arc::new(FakeHost::new());
        host.reply("id -u", 1, "");
        host.reply("systemctl is-active", 3, "");
        host
    }

    #[test]
    fn the_user_name_fits_the_32_character_useradd_limit() {
        assert_eq!(user_name(&AGENT.to_ascii_lowercase()), USER);
        assert_eq!(USER.len(), 32);
    }

    #[tokio::test]
    async fn rejects_ids_that_are_not_ulids_before_touching_the_host() {
        let host = fresh_host();
        let m = manager(&host);
        for bad in [
            "",
            "root",
            "../etc",
            "01ARZ3NDEKTSV4RRFFQ69G5FA;",
            "91ARZ3NDEKTSV4RRFFQ69G5FAW",
        ] {
            let mut r = req(VmKind::Isolated, false);
            r.agent_id = bad.into();
            assert!(matches!(
                m.ensure(&r).await,
                Err(DesktopError::InvalidArgument(_))
            ));
            assert!(matches!(
                m.stop(bad).await,
                Err(DesktopError::InvalidArgument(_))
            ));
        }
        let mut r = req(VmKind::Isolated, false);
        r.display = 0;
        assert!(matches!(
            m.ensure(&r).await,
            Err(DesktopError::InvalidArgument(_))
        ));
        assert_eq!(host.lines(), Vec::<String>::new());
    }

    #[tokio::test]
    async fn creates_a_user_in_the_agent_uid_range() {
        let host = fresh_host();
        // After useradd the lookup succeeds: the longest prefix match wins.
        let m = manager(&host);
        let err = m.ensure(&req(VmKind::Isolated, false)).await.unwrap_err();
        // The scripted host never reports the user afterwards, which must be a policy error.
        assert!(matches!(err, DesktopError::Policy(_)), "{err}");
        let useradd = host
            .lines()
            .into_iter()
            .find(|l| l.starts_with("useradd"))
            .unwrap();
        assert!(useradd.contains("-K UID_MIN=20000"));
        assert!(useradd.contains("-K UID_MAX=59999"));
        assert!(useradd.contains(&format!("--home-dir /home/{USER}")));
        assert!(useradd.contains("--shell /usr/sbin/nologin"));
        assert!(useradd.ends_with(USER));
    }

    #[tokio::test]
    async fn refuses_an_existing_user_with_a_system_uid() {
        let host = Arc::new(FakeHost::new());
        host.reply("id -u", 0, "1000\n");
        let err = manager(&host)
            .ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap_err();
        assert!(matches!(err, DesktopError::Policy(_)));
        assert!(host.lines().iter().all(|l| !l.starts_with("systemd-run")));
    }

    fn healthy_host() -> Arc<FakeHost> {
        let host = Arc::new(FakeHost::new());
        host.reply("id -u", 0, "20001\n");
        host.reply("systemctl is-active", 3, "");
        host
    }

    #[tokio::test]
    async fn ensure_builds_private_home_profile_run_dir_and_starts_the_unit() {
        let host = healthy_host();
        let info = manager(&host)
            .ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap();
        assert_eq!(info.user, USER);
        assert_eq!(info.display, 3);
        assert_eq!(info.vnc_socket, format!("/run/magnet/{USER}/vnc.sock"));
        let lines = host.lines();
        for expected in [
            format!("chown {USER}:{USER} /home/{USER}"),
            format!("chmod 0700 /home/{USER}"),
            format!("install -d -m 0700 -o {USER} -g {USER} /home/{USER}/.config/chromium-profile"),
            "install -d -m 0711 -o root -g root /run/magnet".to_string(),
            format!("install -d -m 0700 -o {USER} -g {USER} /run/magnet/{USER}"),
            format!("rm --force /run/magnet/{USER}/vnc.sock"),
        ] {
            assert!(lines.contains(&expected), "missing {expected}\n{lines:#?}");
        }
        assert!(lines.last().unwrap().starts_with("systemd-run "));
    }

    #[tokio::test]
    async fn the_unit_is_sandboxed_limited_and_listens_on_a_unix_socket_only() {
        let host = healthy_host();
        manager(&host)
            .ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap();
        let run = host.lines().pop().unwrap();
        for needle in [
            &format!("--uid={USER}"),
            "--slice=magnet_agent_01arz3ndektsv4rrffq69g5faw.slice",
            "NoNewPrivileges=yes",
            "PrivateTmp=yes",
            "ProtectHome=tmpfs",
            &format!("BindPaths=/home/{USER}"),
            "RestrictAddressFamilies=AF_UNIX",
            "UMask=0077",
            "MemoryMax=2G",
            "CPUQuota=200%",
            "TasksMax=512",
            &format!("Environment=XAUTHORITY=/run/magnet/{USER}/Xauthority"),
        ] {
            assert!(run.contains(needle), "missing {needle}\n{run}");
        }
        assert!(run.ends_with(&format!(
            "-- /usr/local/libexec/magnet/desktop-session 3 /run/magnet/{USER}/vnc.sock"
        )));
        assert!(!run.contains("/shared"));
        assert!(!run.contains("tcp") && !run.contains("5900"));
    }

    async fn unit_args(transport: Transport) -> Vec<String> {
        let host = healthy_host();
        let cfg = DesktopConfig {
            transport,
            ready_timeout: TEST_CAP,
            ..DesktopConfig::default()
        };
        DesktopManager::with_probe(host.clone(), cfg, FakeProbe::ready_after(0))
            .ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap();
        host.calls().pop().unwrap().args
    }

    #[test]
    fn the_default_desktop_config_is_tcp() {
        assert_eq!(DesktopConfig::default().transport, Transport::Tcp);
    }

    #[tokio::test]
    async fn tcp_desktops_are_unix_only_with_no_ip_rules_or_proxy_env() {
        let args = unit_args(Transport::Tcp).await;
        assert!(args.contains(&"RestrictAddressFamilies=AF_UNIX".to_string()));
        for banned in [
            "AF_INET",
            "IPAddressDeny",
            "IPAddressAllow",
            "SocketBindDeny",
            "PROXY",
            "proxy",
        ] {
            assert!(
                !args.iter().any(|a| a.contains(banned)),
                "{banned} in {args:?}"
            );
        }
    }

    #[tokio::test]
    async fn vsock_desktops_reach_loopback_only_and_never_bind_ip() {
        let args = unit_args(Transport::Vsock).await;
        let proxy = "http://127.0.0.1:3128";
        for prop in [
            "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6".to_string(),
            "IPAddressDeny=any".to_string(),
            "IPAddressAllow=localhost".to_string(),
            "SocketBindDeny=any".to_string(),
            format!("Environment=HTTP_PROXY={proxy} HTTPS_PROXY={proxy} http_proxy={proxy} https_proxy={proxy} NO_PROXY="),
        ] {
            assert!(args.contains(&prop), "missing {prop}\n{args:?}");
        }
        let families = args
            .iter()
            .filter(|a| a.starts_with("RestrictAddressFamilies="));
        assert_eq!(families.count(), 1, "{args:?}");
    }

    #[tokio::test]
    async fn shared_access_is_wired_only_when_allowed() {
        let host = healthy_host();
        let m = manager(&host);
        m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
        let lines = host.lines();
        assert!(lines.contains(&format!("gpasswd --delete {USER} shared")));
        assert!(!lines.iter().any(|l| l.starts_with("usermod")));
        assert!(!lines.contains(&"mkdir -p /shared".to_string()));

        let host = healthy_host();
        let m = manager(&host);
        m.ensure(&req(VmKind::Isolated, true)).await.unwrap();
        let lines = host.lines();
        assert!(lines.contains(&format!("usermod --append --groups shared {USER}")));
        assert!(lines.contains(&"chmod 2770 /shared".to_string()));
        assert!(
            lines.last().unwrap().contains("ReadWritePaths=")
                && lines.last().unwrap().contains(" /shared")
        );

        let host = healthy_host();
        manager(&host)
            .ensure(&req(VmKind::Shared, false))
            .await
            .unwrap();
        assert!(host
            .lines()
            .contains(&format!("usermod --append --groups shared {USER}")));
    }

    #[tokio::test]
    async fn ensure_is_idempotent_for_a_running_desktop() {
        let host = healthy_host();
        host.reply("systemctl is-active", 0, "");
        let bin = DesktopConfig::default().session_bin;
        let shown = format!("{{ path={bin} ; argv[]={bin} 3 /run/s ; pid=1 }}\n");
        host.reply("systemctl show --property=ExecStart", 0, &shown);
        manager(&host)
            .ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap();
        assert!(host.lines().iter().all(|l| !l.starts_with("systemd-run")));
    }

    #[tokio::test]
    async fn ensure_waits_for_the_socket_of_a_desktop_it_just_started() {
        let host = healthy_host();
        let probe = FakeProbe::ready_after(3);
        let info = manager_with(&host, probe.clone())
            .ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap();
        assert_eq!(info.display, 3);
        assert_eq!(probe.polls(), 4);
        assert!(host
            .lines()
            .iter()
            .all(|l| !l.starts_with("systemctl stop")));
    }

    #[tokio::test]
    async fn a_desktop_that_never_gets_a_socket_is_stopped_and_ensure_fails() {
        let host = healthy_host();
        let probe = FakeProbe::never();
        let err = manager_with(&host, probe.clone())
            .ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("desktop_not_ready"), "{err}");
        let lines = host.lines();
        let run = lines
            .iter()
            .position(|l| l.starts_with("systemd-run"))
            .unwrap();
        let stop = lines
            .iter()
            .position(|l| l.starts_with("systemctl stop"))
            .unwrap();
        assert!(run < stop, "{lines:#?}");
        assert!(lines.contains(&format!("rm --force /run/magnet/{USER}/vnc.sock")));
    }

    fn stops(host: &FakeHost) -> usize {
        let stop = |l: &String| l.starts_with("systemctl stop");
        host.lines().iter().filter(|l| stop(l)).count()
    }

    #[tokio::test]
    async fn a_socket_that_answers_on_the_final_probe_under_the_lock_is_not_stopped() {
        let host = healthy_host();
        let probe = FakeProbe::ready_after(CAP_POLLS);
        let info = manager_with(&host, probe.clone())
            .ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap();
        assert_eq!(info.display, 3);
        assert_eq!(probe.polls(), CAP_POLLS + 1);
        assert_eq!(stops(&host), 0);
    }

    /// Pauses once at the first pause until released, and never accepts.
    #[derive(Default)]
    struct GatedProbe {
        paused: tokio::sync::Notify,
        resume: tokio::sync::Notify,
        gated: std::sync::atomic::AtomicBool,
    }

    #[async_trait::async_trait]
    impl SocketProbe for GatedProbe {
        async fn accepts(&self, _path: &str) -> bool {
            false
        }

        async fn pause(&self, _dur: Duration) {
            if !self.gated.swap(true, std::sync::atomic::Ordering::SeqCst) {
                self.paused.notify_one();
                self.resume.notified().await;
            }
        }
    }

    #[tokio::test]
    async fn a_cap_does_not_stop_a_unit_a_newer_start_replaced() {
        let host = healthy_host();
        let probe = Arc::new(GatedProbe::default());
        let m = DesktopManager::with_probe(
            host.clone(),
            DesktopConfig {
                ready_timeout: TEST_CAP,
                ..DesktopConfig::default()
            },
            probe.clone(),
        );
        let r = req(VmKind::Isolated, false);
        let replace = async {
            probe.paused.notified().await;
            m.stop(AGENT).await.unwrap();
            assert!(m.bring_up(&r).await.unwrap().1.is_some());
            probe.resume.notify_one();
        };
        let (first, ()) = tokio::join!(m.ensure(&r), replace);
        assert!(first.unwrap_err().to_string().contains("desktop_not_ready"));
        let lines = host.lines();
        let last_run = lines.iter().rposition(|l| l.starts_with("systemd-run"));
        let last_stop = lines.iter().rposition(|l| l.starts_with("systemctl stop"));
        assert!(last_run > last_stop, "{lines:#?}");
        assert_eq!(stops(&host), 1, "only the explicit stop: {lines:#?}");
    }

    #[tokio::test]
    async fn a_running_desktop_whose_socket_answers_returns_after_one_connect() {
        let host = healthy_host();
        host.reply("systemctl is-active", 0, "");
        let bin = DesktopConfig::default().session_bin;
        let shown = format!("{{ path={bin} ; argv[]={bin} 3 /run/s ; pid=1 }}\n");
        host.reply("systemctl show --property=ExecStart", 0, &shown);
        let probe = FakeProbe::ready_after(0);
        manager_with(&host, probe.clone())
            .ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap();
        assert_eq!(probe.polls(), 1);
    }

    #[tokio::test]
    async fn a_running_desktop_without_a_socket_fails_but_is_not_stopped() {
        let host = healthy_host();
        host.reply("systemctl is-active", 0, "");
        let bin = DesktopConfig::default().session_bin;
        let shown = format!("{{ path={bin} ; argv[]={bin} 3 /run/s ; pid=1 }}\n");
        host.reply("systemctl show --property=ExecStart", 0, &shown);
        let err = manager_with(&host, FakeProbe::never())
            .ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("desktop_not_ready"), "{err}");
        assert!(host
            .lines()
            .iter()
            .all(|l| !l.starts_with("systemctl stop")));
    }

    #[tokio::test]
    async fn stop_stops_the_unit_and_removes_the_socket_but_keeps_the_home() {
        let host = healthy_host();
        host.reply("systemctl stop", 5, "");
        manager(&host).stop(AGENT).await.unwrap();
        assert_eq!(
            host.lines(),
            [
                "systemctl stop magnet-desktop-01arz3ndektsv4rrffq69g5faw.service".to_string(),
                format!("rm --force /run/magnet/{USER}/vnc.sock"),
            ]
        );
    }

    /// A manager with `AGENT`'s desktop started on display 3, and the number of host lines so far.
    async fn running(host: &Arc<FakeHost>) -> (DesktopManager, usize) {
        let m = manager(host);
        m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
        (m, host.lines().len())
    }

    #[tokio::test]
    async fn agent_input_runs_xdotool_as_the_agent_user_on_its_display() {
        let host = healthy_host();
        let (m, before) = running(&host).await;
        m.agent_input(AGENT, 3, "click", &["1".to_string()])
            .await
            .unwrap();
        assert_eq!(
            host.lines()[before..],
            [format!(
                "runuser -u {USER} -- env DISPLAY=:3 XAUTHORITY=/run/magnet/{USER}/Xauthority xdotool click 1"
            )]
        );
    }

    #[tokio::test]
    async fn agent_input_is_refused_unless_it_names_the_display_of_the_agents_desktop() {
        let host = healthy_host();
        let click = ["1".to_string()];
        let err = manager(&host).agent_input(AGENT, 3, "click", &click).await;
        assert_eq!(err, Err(DesktopError::DisplayMismatch), "no desktop yet");
        let (m, before) = running(&host).await;
        let err = m.agent_input(AGENT, 4, "click", &click).await;
        assert_eq!(err, Err(DesktopError::DisplayMismatch));
        assert_eq!(host.lines().len(), before);

        let other = DesktopRequest {
            agent_id: "01ARZ3NDEKTSV4RRFFQ69G5FAX".into(),
            ..req(VmKind::Shared, false)
        };
        assert_eq!(m.ensure(&other).await, Err(DesktopError::DisplayMismatch));
        let err = m.agent_input(&other.agent_id, 3, "click", &click).await;
        assert_eq!(err, Err(DesktopError::DisplayMismatch));

        host.reply("systemctl is-active", 0, "");
        let moved = DesktopRequest {
            display: 5,
            ..req(VmKind::Isolated, false)
        };
        assert_eq!(
            m.ensure(&moved).await.unwrap().display,
            3,
            "a running desktop keeps its display"
        );
        let err = m.agent_input(AGENT, 5, "click", &click).await;
        assert_eq!(err, Err(DesktopError::DisplayMismatch));

        m.stop(AGENT).await.unwrap();
        let err = m.agent_input(AGENT, 3, "click", &click).await;
        assert_eq!(
            err,
            Err(DesktopError::DisplayMismatch),
            "a stopped desktop has no display"
        );
    }

    #[tokio::test]
    async fn after_a_daemon_restart_the_display_is_read_from_the_running_unit() {
        let host = healthy_host();
        host.reply("systemctl is-active", 0, "");
        let bin = DesktopConfig::default().session_bin;
        let shown = format!("{{ path={bin} ; argv[]={bin} 7 /run/s ; pid=1 }}\n");
        host.reply("systemctl show --property=ExecStart", 0, &shown);
        let m = manager(&host);
        assert_eq!(
            m.ensure(&req(VmKind::Isolated, false))
                .await
                .unwrap()
                .display,
            7
        );
        let click = ["1".to_string()];
        let err = m.agent_input(AGENT, 3, "click", &click).await;
        assert_eq!(
            err,
            Err(DesktopError::DisplayMismatch),
            "the requested display"
        );
        m.agent_input(AGENT, 7, "click", &click).await.unwrap();

        host.reply(
            "systemctl show --property=ExecStart",
            0,
            "{ argv[]=/bin/sh 7 ; }",
        );
        let fresh = manager(&host);
        let err = fresh
            .ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap_err();
        assert!(matches!(err, DesktopError::Policy(_)), "{err}");
        let err = fresh.agent_input(AGENT, 3, "click", &click).await;
        assert_eq!(err, Err(DesktopError::DisplayMismatch));
    }

    const OTHER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
    const OTHER_UNIT: &str = "magnet-desktop-01arz3ndektsv4rrffq69g5fax.service";

    /// A host where `OTHER`'s desktop unit runs on display 5, left over from before a restart.
    fn host_with_other_on_5() -> Arc<FakeHost> {
        let host = healthy_host();
        let bin = DesktopConfig::default().session_bin;
        let listed = format!("{OTHER_UNIT} loaded active running {OTHER_UNIT}\n");
        host.reply("systemctl list-units", 0, &listed);
        let shown = format!("{{ path={bin} ; argv[]={bin} 5 /run/s ; pid=1 }}\n");
        let show = format!("systemctl show --property=ExecStart --value {OTHER_UNIT}");
        host.reply(&show, 0, &shown);
        host
    }

    fn on_display(display: i32) -> DesktopRequest {
        DesktopRequest {
            display,
            ..req(VmKind::Shared, false)
        }
    }

    fn started(host: &FakeHost) -> bool {
        host.lines().iter().any(|l| l.starts_with("systemd-run"))
    }

    #[tokio::test]
    async fn after_a_daemon_restart_another_agents_running_display_is_refused() {
        let host = host_with_other_on_5();
        let m = manager(&host);
        assert_eq!(
            m.ensure(&on_display(5)).await,
            Err(DesktopError::DisplayMismatch)
        );
        assert!(!started(&host), "nothing is started on the other's display");
        let click = ["1".to_string()];
        let err = m.agent_input(AGENT, 5, "click", &click).await;
        assert_eq!(err, Err(DesktopError::DisplayMismatch));
        m.agent_input(OTHER, 5, "click", &click).await.unwrap();
        assert_eq!(m.ensure(&on_display(3)).await.unwrap().display, 3);
    }

    /// Scripts the host so that reading the running desktops fails one way.
    type Breaker = fn(&FakeHost);

    fn list_units(host: &FakeHost, status: i32, listed: &str) {
        host.reply("systemctl list-units", status, listed);
    }

    fn show_other(host: &FakeHost, status: i32, shown: &str) {
        let show = format!("systemctl show --property=ExecStart --value {OTHER_UNIT}");
        host.reply(&show, status, shown);
    }

    /// Also lists `AGENT`'s unit, started on display 5 like `OTHER`'s.
    fn agent_also_on_5(host: &FakeHost) {
        let unit = format!("magnet-desktop-{}.service", AGENT.to_ascii_lowercase());
        list_units(host, 0, &format!("{OTHER_UNIT} loaded\n{unit} loaded\n"));
        let bin = DesktopConfig::default().session_bin;
        let shown = format!("{{ path={bin} ; argv[]={bin} 5 /run/s ; pid=1 }}\n");
        host.reply(
            &format!("systemctl show --property=ExecStart --value {unit}"),
            0,
            &shown,
        );
    }

    #[tokio::test]
    async fn ensure_fails_closed_when_the_running_desktops_cannot_be_read() {
        let unreadable: [(&str, Breaker); 5] = [
            ("list-units fails", |h| list_units(h, 1, "")),
            ("unexpected unit", |h| {
                list_units(h, 0, "magnet-desktop-x.service loaded\n");
            }),
            ("show fails", |h| show_other(h, 1, "")),
            ("no display", |h| show_other(h, 0, "{ argv[]=/bin/sh 5 ; }")),
            ("two units on one display", agent_also_on_5),
        ];
        for (case, break_it) in unreadable {
            let host = host_with_other_on_5();
            break_it(&host);
            let err = manager(&host).ensure(&on_display(5)).await.unwrap_err();
            assert!(matches!(err, DesktopError::Policy(_)), "{case}: {err}");
            assert!(!started(&host), "{case}");
        }

        let host = host_with_other_on_5();
        host.reply("systemctl list-units", 1, "");
        let m = manager(&host);
        assert!(m.ensure(&on_display(5)).await.is_err());
        host.reply("systemctl list-units", 0, &format!("{OTHER_UNIT} loaded\n"));
        assert_eq!(
            m.ensure(&on_display(5)).await,
            Err(DesktopError::DisplayMismatch),
            "a failed read is retried on the next ensure"
        );
    }

    #[tokio::test]
    async fn a_failed_stop_keeps_the_display_binding() {
        let host = healthy_host();
        let (m, _) = running(&host).await;
        host.reply("systemctl stop", 1, "");
        assert!(matches!(
            m.stop(AGENT).await,
            Err(DesktopError::CommandFailed { status: 1, .. })
        ));
        m.agent_input(AGENT, 3, "click", &["1".to_string()])
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn agent_input_is_refused_while_the_user_holds_the_lock_and_runs_nothing() {
        let host = healthy_host();
        let (m, before) = running(&host).await;
        m.set_control(AGENT, true).unwrap();
        assert!(m.is_held_by_user(AGENT).unwrap());
        let err = m
            .agent_input(AGENT, 3, "type", &["hello".to_string()])
            .await
            .unwrap_err();
        assert_eq!(err, DesktopError::ControlHeldByUser);
        assert_eq!(host.lines().len(), before);
        m.set_control(AGENT, false).unwrap();
        m.agent_input(AGENT, 3, "type", &["hello".to_string()])
            .await
            .unwrap();
        assert_eq!(host.lines().len(), before + 1);
    }

    #[tokio::test]
    async fn the_gate_is_per_agent() {
        let host = healthy_host();
        let (m, _) = running(&host).await;
        m.set_control(AGENT, true).unwrap();
        let other = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
        m.ensure(&DesktopRequest {
            agent_id: other.into(),
            display: 4,
            ..req(VmKind::Shared, false)
        })
        .await
        .unwrap();
        assert!(!m.is_held_by_user(other).unwrap());
        m.agent_input(other, 4, "key", &["ctrl+l".to_string()])
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn agent_input_rejects_malformed_actions_before_touching_the_host() {
        let host = healthy_host();
        let m = manager(&host);
        let s = |v: &[&str]| v.iter().map(|x| (*x).to_string()).collect::<Vec<_>>();
        for (kind, args) in [
            ("drag", s(&[])),
            ("click", s(&["9"])),
            ("move", s(&["1"])),
            ("move", s(&["a", "b"])),
            ("key", s(&["ctrl; rm -rf /"])),
            ("type", s(&[""])),
        ] {
            let err = m.agent_input(AGENT, 3, kind, &args).await.unwrap_err();
            assert!(matches!(err, DesktopError::InvalidArgument(_)), "{kind}");
        }
        assert!(matches!(
            m.agent_input("nope", 3, "click", &s(&["1"])).await,
            Err(DesktopError::InvalidArgument(_))
        ));
        assert!(matches!(
            m.agent_input(AGENT, 0, "click", &s(&["1"])).await,
            Err(DesktopError::InvalidArgument(_))
        ));
        assert_eq!(host.lines().len(), 0);
    }

    fn strings(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| (*x).to_string()).collect()
    }

    fn json_of(out: &InputOutput) -> serde_json::Value {
        assert_eq!(out.content_type, CONTENT_TYPE_JSON);
        serde_json::from_slice(&out.result).unwrap()
    }

    const EXEC_UNIT: &str = "systemd-run --unit=magnet-exec-";

    #[tokio::test]
    async fn exec_runs_sh_c_as_the_agent_in_a_sandboxed_unit_in_its_home() {
        let host = healthy_host();
        let (m, before) = running(&host).await;
        let reply = LimitedReply {
            status: 0,
            stdout: b"hi\n".to_vec(),
            stderr: b"warn\n".to_vec(),
            hangs: false,
        };
        host.reply_limited(EXEC_UNIT, reply);
        let out = m
            .agent_input(
                AGENT,
                3,
                "exec",
                &strings(&["echo hi; echo warn >&2", "30"]),
            )
            .await
            .unwrap();
        let json = json_of(&out);
        assert_eq!(json["exit_code"], 0);
        assert_eq!(json["stdout"], "hi\n");
        assert_eq!(json["stderr"], "warn\n");
        assert_eq!(json["timed_out"], false);
        assert_eq!(json["stdout_truncated"], false);
        let calls = host.calls();
        assert_eq!(calls.len(), before + 1, "nothing but the unit runs");
        let run = &calls[before];
        assert_eq!(run.program, "systemd-run");
        assert_eq!(
            run.args[run.args.len() - 4..],
            strings(&["--", "/bin/sh", "-c", "echo hi; echo warn >&2"]),
            "the command is one argv element of the only shell"
        );
        for arg in [
            format!("--uid={USER}"),
            format!("--gid={USER}"),
            format!("--working-directory=/home/{USER}"),
            "--slice=magnet_agent_01arz3ndektsv4rrffq69g5faw.slice".into(),
            "--wait".into(),
            "--pipe".into(),
            "NoNewPrivileges=yes".into(),
            "ProtectHome=tmpfs".into(),
            format!("BindPaths=/home/{USER}"),
            "RestrictAddressFamilies=AF_UNIX".into(),
            "Environment=DISPLAY=:3".into(),
            format!("Environment=XAUTHORITY=/run/magnet/{USER}/Xauthority"),
            format!("RuntimeMaxSec={}", 30 + EXEC_UNIT_GRACE_S),
        ] {
            assert!(run.args.contains(&arg), "missing {arg}\n{:?}", run.args);
        }
        assert!(!run.args.iter().any(|a| a.starts_with("Restart=")));
        let limits = host.limits()[0];
        assert_eq!(limits.timeout, Duration::from_secs(30));
        assert_eq!(
            (limits.max_stdout, limits.max_stderr),
            (EXEC_STDOUT_MAX_BYTES, EXEC_STDERR_MAX_BYTES)
        );
    }

    #[tokio::test]
    async fn exec_cuts_stdout_and_stderr_at_their_caps_and_says_so() {
        let host = healthy_host();
        let (m, _) = running(&host).await;
        let reply = LimitedReply {
            status: 1,
            stdout: vec![b'o'; EXEC_STDOUT_MAX_BYTES + 1],
            stderr: vec![b'e'; EXEC_STDERR_MAX_BYTES + 7],
            hangs: false,
        };
        host.reply_limited(EXEC_UNIT, reply);
        let out = m
            .agent_input(AGENT, 3, "exec", &strings(&["yes", "5"]))
            .await
            .unwrap();
        let json = json_of(&out);
        assert_eq!(json["exit_code"], 1);
        assert_eq!(
            json["stdout"].as_str().unwrap().len(),
            EXEC_STDOUT_MAX_BYTES
        );
        assert_eq!(
            json["stderr"].as_str().unwrap().len(),
            EXEC_STDERR_MAX_BYTES
        );
        assert_eq!(json["stdout_truncated"], true);
        assert_eq!(json["stderr_truncated"], true);
    }

    #[tokio::test]
    async fn exec_at_its_timeout_reports_timed_out_and_stops_its_unit() {
        let host = healthy_host();
        let (m, before) = running(&host).await;
        let reply = LimitedReply {
            stdout: b"partial".to_vec(),
            hangs: true,
            ..LimitedReply::default()
        };
        host.reply_limited(EXEC_UNIT, reply);
        let out = m
            .agent_input(AGENT, 3, "exec", &strings(&["sleep 999", "1"]))
            .await
            .unwrap();
        let json = json_of(&out);
        assert_eq!(json["timed_out"], true);
        assert_eq!(json["exit_code"], serde_json::Value::Null);
        assert_eq!(json["stdout"], "partial");
        let lines = host.lines();
        assert!(lines[before]
            .starts_with("systemd-run --unit=magnet-exec-01arz3ndektsv4rrffq69g5faw-1 "));
        assert_eq!(
            lines[before + 1..],
            ["systemctl stop magnet-exec-01arz3ndektsv4rrffq69g5faw-1.service".to_string()]
        );
    }

    #[tokio::test]
    async fn new_kinds_act_only_for_the_agent_whose_desktop_runs_on_the_display() {
        let host = healthy_host();
        let (m, _) = running(&host).await;
        m.ensure(&DesktopRequest {
            agent_id: OTHER.into(),
            display: 4,
            ..req(VmKind::Shared, false)
        })
        .await
        .unwrap();
        let before = host.lines().len();
        let exec = strings(&["id", "5"]);
        for (kind, args) in [
            ("exec", exec.clone()),
            ("ui_tree", vec![]),
            ("screenshot", vec![]),
        ] {
            let err = m.agent_input(AGENT, 4, kind, &args).await;
            assert_eq!(
                err,
                Err(DesktopError::DisplayMismatch),
                "{kind} on the other's display"
            );
            let unknown = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
            let err = m.agent_input(unknown, 3, kind, &args).await;
            assert_eq!(
                err,
                Err(DesktopError::DisplayMismatch),
                "{kind} of an unknown agent"
            );
            let err = m.agent_input("agent-x", 3, kind, &args).await;
            assert!(
                matches!(err, Err(DesktopError::InvalidArgument(_))),
                "{kind}"
            );
        }
        assert_eq!(host.lines().len(), before);
    }

    #[tokio::test]
    async fn every_x_client_of_an_agent_presents_its_own_cookie_and_never_another_agents() {
        let host = healthy_host();
        let (m, _) = running(&host).await;
        let other = DesktopRequest {
            agent_id: OTHER.into(),
            display: 4,
            ..req(VmKind::Isolated, false)
        };
        m.ensure(&other).await.unwrap();
        let other_user = user_name(&OTHER.to_ascii_lowercase());
        host.reply_limited(
            "runuser",
            LimitedReply {
                stdout: [PNG_SIGNATURE, b"{}"].concat(),
                ..LimitedReply::default()
            },
        );
        for (agent, display, user, foreign) in [
            (AGENT, 3, USER, other_user.as_str()),
            (OTHER, 4, other_user.as_str(), USER),
        ] {
            let before = host.calls().len();
            for (kind, args) in [
                ("click", strings(&["1"])),
                ("exec", strings(&["id", "5"])),
                ("ui_tree", vec![]),
                ("screenshot", vec![]),
            ] {
                // The canned reply fits only one of ui_tree / screenshot; the call is what counts.
                let _ = m.agent_input(agent, display, kind, &args).await;
            }
            let own = format!("XAUTHORITY=/run/magnet/{user}/Xauthority");
            let calls = &host.calls()[before..];
            assert_eq!(calls.len(), 4, "{agent}");
            for call in calls {
                let line = call.line();
                let cookies: Vec<_> = call
                    .args
                    .iter()
                    .filter(|a| a.contains("XAUTHORITY="))
                    .collect();
                assert_eq!(cookies.len(), 1, "one cookie per client: {line}");
                assert!(cookies[0].ends_with(&own), "{agent}: {line}");
                assert!(!line.contains(foreign), "{agent} touches {foreign}: {line}");
            }
        }
        let units: Vec<_> = host
            .lines()
            .into_iter()
            .filter(|l| l.starts_with("systemd-run --unit=magnet-desktop-"))
            .collect();
        assert_eq!(units.len(), 2);
        assert!(units[0].contains(&format!(
            "Environment=XAUTHORITY=/run/magnet/{USER}/Xauthority"
        )));
        assert!(units[1].contains(&format!(
            "Environment=XAUTHORITY=/run/magnet/{other_user}/Xauthority"
        )));
    }

    #[test]
    fn the_largest_exec_result_fits_the_daemon_result_cap() {
        // Worst case exec JSON: every byte a control character, escaped as \u00XX.
        let full = crate::host::Limited {
            stdout: vec![1; EXEC_STDOUT_MAX_BYTES],
            stderr: vec![1; EXEC_STDERR_MAX_BYTES],
            ..crate::host::Limited::default()
        };
        assert!(exec_result(&full).len() <= RESULT_MAX_BYTES);
    }

    #[tokio::test]
    async fn new_kinds_are_refused_while_the_user_holds_the_lock() {
        let host = healthy_host();
        let (m, before) = running(&host).await;
        m.set_control(AGENT, true).unwrap();
        let exec = strings(&["id", "5"]);
        for (kind, args) in [("exec", exec), ("ui_tree", vec![]), ("screenshot", vec![])] {
            let err = m.agent_input(AGENT, 3, kind, &args).await;
            assert_eq!(err, Err(DesktopError::ControlHeldByUser), "{kind}");
        }
        assert_eq!(host.lines().len(), before);
    }

    #[tokio::test]
    async fn new_kinds_reject_malformed_arguments_before_touching_the_host() {
        let host = healthy_host();
        let (m, before) = running(&host).await;
        let long = "x".repeat(EXEC_COMMAND_MAX_BYTES + 1);
        let below = (EXEC_TIMEOUT_MIN_S - 1).to_string();
        let above = (EXEC_TIMEOUT_MAX_S + 1).to_string();
        for (kind, args) in [
            ("exec", strings(&["", "5"])),
            ("exec", strings(&["id", &below])),
            ("exec", strings(&["id", &above])),
            ("exec", strings(&["id", "+5"])),
            ("exec", strings(&["id"])),
            ("exec", strings(&["a\0b", "5"])),
            ("exec", vec![long, "5".into()]),
            ("ui_tree", strings(&["1"])),
            ("screenshot", strings(&["1"])),
        ] {
            let err = m.agent_input(AGENT, 3, kind, &args).await;
            assert!(
                matches!(err, Err(DesktopError::InvalidArgument(_))),
                "{kind} {args:?}"
            );
        }
        assert_eq!(host.lines().len(), before);
    }

    /// The `runuser ... env -i` prefix every helper of `AGENT` on display 3 starts with.
    fn helper_prefix() -> Vec<String> {
        strings(&[
            "-u",
            USER,
            "--",
            "env",
            "-i",
            "PATH=/usr/local/bin:/usr/bin:/bin",
            &format!("HOME=/home/{USER}"),
            "DISPLAY=:3",
            &format!("XAUTHORITY=/run/magnet/{USER}/Xauthority"),
            &format!("DBUS_SESSION_BUS_ADDRESS=unix:path=/run/magnet/{USER}/bus"),
        ])
    }

    fn args_of(kind: &str, args: &[&str]) -> Result<Vec<String>, DesktopError> {
        xdotool_args(kind, &strings(args))
    }

    #[test]
    fn click_with_coordinates_is_one_mousemove_and_click() {
        assert_eq!(
            args_of("click", &["1", "640", "400"]),
            Ok(strings(&["mousemove", "640", "400", "click", "1"]))
        );
        assert_eq!(args_of("click", &["3"]), Ok(strings(&["click", "3"])));
    }

    #[test]
    fn click_rejects_one_coordinate_and_non_integers() {
        for args in [
            &["1", "5"][..],
            &["1", "5", "-3"],
            &["1", "5", "x"],
            &["1", "5", ""],
            &["4", "5", "6"],
            &["1", "5", "6", "7"],
        ] {
            let err = args_of("click", args);
            assert!(
                matches!(err, Err(DesktopError::InvalidArgument(_))),
                "{args:?}"
            );
        }
    }

    #[test]
    fn scroll_maps_all_four_directions_to_wheel_buttons() {
        for (direction, button) in [("up", "4"), ("down", "5"), ("left", "6"), ("right", "7")] {
            assert_eq!(
                args_of("scroll", &[direction]),
                Ok(strings(&["click", button]))
            );
        }
        assert!(args_of("scroll", &["sideways"]).is_err());
    }

    #[test]
    fn type_waits_five_milliseconds_between_characters() {
        assert_eq!(
            args_of("type", &["hi"]),
            Ok(strings(&["type", "--delay", "5", "--", "hi"]))
        );
    }

    #[tokio::test]
    async fn ui_tree_runs_the_helper_as_the_agent_on_its_own_display() {
        let host = healthy_host();
        let (m, before) = running(&host).await;
        let tree = br#"{"windows":[],"focused_window":null,"records":[],"dropped":0}"#;
        let reply = LimitedReply {
            stdout: tree.to_vec(),
            ..LimitedReply::default()
        };
        host.reply_limited("runuser", reply);
        let out = m.agent_input(AGENT, 3, "ui_tree", &[]).await.unwrap();
        assert_eq!(out.content_type, CONTENT_TYPE_JSON);
        let text = String::from_utf8(out.result).unwrap();
        assert!(text.starts_with("UI tree; [n] role"), "{text}");
        let call = &host.calls()[before];
        assert_eq!(call.program, "runuser");
        let mut expected = helper_prefix();
        expected.extend(strings(&[
            "python3",
            "-I",
            "-c",
            UI_TREE_SCRIPT,
            &UI_TREE_MAX_NODES.to_string(),
            &UI_TREE_MAX_BYTES.to_string(),
        ]));
        assert_eq!(call.args, expected);
        let limits = host.limits()[0];
        assert_eq!(
            (limits.timeout, limits.max_stdout),
            (UI_TREE_TIMEOUT, UI_TREE_MAX_BYTES)
        );

        let reply = LimitedReply {
            stdout: b"not json".to_vec(),
            ..LimitedReply::default()
        };
        host.reply_limited("runuser", reply);
        let err = m.agent_input(AGENT, 3, "ui_tree", &[]).await.unwrap_err();
        assert!(err.to_string().contains("no JSON"), "{err}");
    }

    #[tokio::test]
    async fn screenshot_captures_only_the_agents_display_scaled_and_capped() {
        let host = healthy_host();
        let (m, before) = running(&host).await;
        let png = [PNG_SIGNATURE, b"rest"].concat();
        let reply = LimitedReply {
            stdout: png.clone(),
            ..LimitedReply::default()
        };
        host.reply_limited("runuser", reply);
        let out = m.agent_input(AGENT, 3, "screenshot", &[]).await.unwrap();
        assert_eq!(
            out,
            InputOutput {
                result: png,
                content_type: CONTENT_TYPE_PNG
            }
        );
        let call = &host.calls()[before];
        let mut expected = helper_prefix();
        expected.extend(strings(&[
            "import",
            "-window",
            "root",
            "-resize",
            "1280x800>",
            "png:-",
        ]));
        assert_eq!(call.args, expected);
        let limits = host.limits()[0];
        assert_eq!(
            (limits.timeout, limits.max_stdout),
            (SCREENSHOT_TIMEOUT, SCREENSHOT_MAX_BYTES)
        );

        for (reply, why) in [
            (
                LimitedReply {
                    stdout: b"GIF89a".to_vec(),
                    ..LimitedReply::default()
                },
                "no PNG",
            ),
            (
                LimitedReply {
                    stdout: vec![0; SCREENSHOT_MAX_BYTES + 1],
                    ..LimitedReply::default()
                },
                "exceeds",
            ),
            (
                LimitedReply {
                    hangs: true,
                    ..LimitedReply::default()
                },
                "timed out",
            ),
        ] {
            host.reply_limited("runuser", reply);
            let err = m
                .agent_input(AGENT, 3, "screenshot", &[])
                .await
                .unwrap_err();
            assert!(err.to_string().contains(why), "{why}: {err}");
        }
        host.reply_limited(
            "runuser",
            LimitedReply {
                status: 1,
                ..LimitedReply::default()
            },
        );
        let err = m
            .agent_input(AGENT, 3, "screenshot", &[])
            .await
            .unwrap_err();
        assert!(
            matches!(err, DesktopError::CommandFailed { status: 1, .. }),
            "{err}"
        );
    }
}
