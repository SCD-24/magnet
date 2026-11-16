//! Background programs: an agent's long-running commands (servers, daemons), each in a transient
//! unit that outlives the call that started it.
//!
//! A program has less than an `exec` unit, because it keeps running while the user holds control
//! and the control lock only gates *starting* an action. It must not be able to send input then
//! (requirement 9 of docs/architecture/agent-computer.md), so it gets no desktop display (only, if
//! asked, its own: `DISPLAY_WRAPPER`), no run directory and no `AF_UNIX` sockets, which shuts out
//! the abstract X socket with a cookie copied by `exec`. Desktop mode (user-approved) gives it the
//! desktop as `exec` has it, and the lock does not stop it once running. Its own PID namespace stops
//! it signalling the desktop's processes or writing their `/proc/<pid>/mem`. Known leftovers: all
//! of the home is read-write, Chromium profile included; an X fd passed from a live `exec` survives.
//!
//! Ports: loopback is not per-uid, so agents on a shared VM can reach each other's programs. The
//! image's systemd lacks `BPF_FRAMEWORK`, so `SocketBindAllow` is not enforced. Binds are limited by
//! the `ip_unprivileged_port_start` sysctl instead, which keeps every agent below
//! [`PROGRAM_PORT_MIN`], and so off the egress relay and the daemon's ports, even while the daemon
//! restarts. The kernel refuses a floor above the bottom of `ip_local_port_range`, so the
//! ephemeral range moves above the program range first. [`PROGRAM_PORT_MAX`] is what agents are
//! told, not a limit anything enforces.
//!
//! The unit's name carries the program's name, so the mapping survives a daemon restart. Units are
//! never collected or restarted, and a cold boot simply leaves none; the logs live in the home.

use std::io::Read;

use serde_json::{json, Value};
use token_verify::input::{
    program_name_ok, PROGRAM_COMMAND_MAX_CHARS, PROGRAM_LOG_LINES_MAX, PROGRAM_LOG_LINES_MIN,
};

use super::input::{bad_input, user_name, validate_agent, InputOutput, CONTENT_TYPE_JSON};
use super::programs_awake::parse_name;
use super::programs_unit::{program_unit_name, unit_prefix, Mode};
use super::session::{DesktopManager, SYSTEMCTL_NOT_LOADED};
use crate::error::DesktopError;
use crate::host::{Cmd, HostError};
use crate::shared;
use crate::transport::{Transport, EGRESS_PROXY_PORT};

/// Lowest port a program may bind, and the value the daemon writes to [`PORT_FLOOR_SYSCTL`].
pub const PROGRAM_PORT_MIN: u16 = 41_000;
/// Top of the range agents are told to use. Not enforced: the sysctl sets a floor only.
pub const PROGRAM_PORT_MAX: u16 = 48_999;
/// Most programs an agent has loaded, finished ones included. A start evicts finished ones to
/// make room, so they cannot fill the cap.
pub const MAX_PROGRAMS_PER_AGENT: usize = 5;
/// The sysctl behind the port floor. It covers IPv4 and IPv6 despite its name.
pub const PORT_FLOOR_SYSCTL: &str = "/proc/sys/net/ipv4/ip_unprivileged_port_start";
/// The sysctl behind [`EPHEMERAL_PORT_RANGE`].
pub const EPHEMERAL_RANGE_SYSCTL: &str = "/proc/sys/net/ipv4/ip_local_port_range";
/// Ports the kernel picks for outgoing connections: above the programs' range, and never below the
/// floor, which the kernel would refuse.
const EPHEMERAL_PORT_RANGE: &str = "49000 60999";
const EPHEMERAL_PORT_MIN: u16 = 49_000;
/// Default `MemoryMax` of an agent's programs together. The per-unit default of 2G equals the
/// whole guest, so one program could OOM it. This is the value on a guest of 2 GiB or less;
/// `limits::scale_to_guest` raises it on a bigger guest. Like every limit it is a ceiling, not
/// a reservation.
pub(super) const DEFAULT_PROGRAM_MEMORY_MAX: &str = "768M";

/// The daemon's default health port (`DEFAULT_PORT` in main.rs).
const DAEMON_HEALTH_PORT: u16 = 4230;
const _: () =
    assert!(EGRESS_PROXY_PORT < PROGRAM_PORT_MIN && DAEMON_HEALTH_PORT < PROGRAM_PORT_MIN);
const _: () = assert!(PROGRAM_PORT_MAX < EPHEMERAL_PORT_MIN);

/// Bytes of the random part of a unit name.
const UNIT_RANDOM_BYTES: usize = 8;

/// A validated `start_program`; `mode` says which display it gets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct StartProgram {
    name: String,
    command: String,
    mode: Mode,
}

/// What systemd says about a loaded program unit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum State {
    /// Still has processes (or is starting or stopping).
    Running,
    /// Ended with status 0.
    Exited,
    /// Ended otherwise.
    Failed,
}

impl State {
    fn label(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Exited => "exited",
            Self::Failed => "failed",
        }
    }
}

/// One of an agent's loaded program units.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Program {
    pub(super) unit: String,
    pub(super) name: String,
    pub(super) state: State,
}

/// Validates `start_program`'s `[name, command]`, with `"true"` (own display) or `"desktop"`.
pub(super) fn parse_start(args: &[String]) -> Result<StartProgram, DesktopError> {
    let (name, command, mode) = match args {
        [name, command] => (name, command, Mode::Plain),
        [name, command, flag] if flag == "true" => (name, command, Mode::Own),
        [name, command, flag] if flag == "desktop" => (name, command, Mode::Desktop),
        _ => return Err(bad_input("malformed input arguments")),
    };
    let chars = command.chars().count();
    if !program_name_ok(name)
        || chars == 0
        || chars > PROGRAM_COMMAND_MAX_CHARS
        || command.contains('\0')
    {
        return Err(bad_input("malformed input arguments"));
    }
    Ok(StartProgram {
        name: name.clone(),
        command: command.clone(),
        mode,
    })
}

fn parse_tail_lines(lines: &str) -> Result<i64, DesktopError> {
    lines
        .chars()
        .all(|c| c.is_ascii_digit())
        .then(|| lines.parse::<i64>().ok())
        .flatten()
        .filter(|n| (PROGRAM_LOG_LINES_MIN..=PROGRAM_LOG_LINES_MAX).contains(n))
        .ok_or_else(|| bad_input("malformed input arguments"))
}

/// Moves the ephemeral range, writes the port floor, and reads both back, in that order because
/// the kernel refuses a floor above the range. Called once at daemon startup, as root. An error
/// means agents may bind low ports: the caller logs it, and `start_program` stays refused.
///
/// # Errors
/// When a file cannot be written or read, or does not hold its value afterwards.
pub fn raise_port_floor(floor_path: &str, range_path: &str) -> Result<(), DesktopError> {
    let failed =
        |path: &str, what: String| DesktopError::Policy(format!("port floor {path}: {what}"));
    std::fs::write(range_path, EPHEMERAL_PORT_RANGE)
        .map_err(|e| failed(range_path, e.to_string()))?;
    std::fs::write(floor_path, PROGRAM_PORT_MIN.to_string())
        .map_err(|e| failed(floor_path, e.to_string()))?;
    if ports_are_limited(floor_path, range_path) {
        Ok(())
    } else {
        Err(failed(floor_path, "the values did not hold".into()))
    }
}

/// Whether both sysctls read back as [`raise_port_floor`] set them; the kernel separates the
/// range's two values with a tab.
fn ports_are_limited(floor_path: &str, range_path: &str) -> bool {
    let words = |path: &str| {
        std::fs::read_to_string(path)
            .map(|v| v.split_whitespace().collect::<Vec<_>>().join(" "))
            .ok()
    };
    words(floor_path) == Some(PROGRAM_PORT_MIN.to_string())
        && words(range_path).as_deref() == Some(EPHEMERAL_PORT_RANGE)
}

pub(super) fn random_hex() -> Result<String, DesktopError> {
    let mut bytes = [0_u8; UNIT_RANDOM_BYTES];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .map_err(|e| DesktopError::Host(HostError(format!("read /dev/urandom: {e}"))))?;
    Ok(hex::encode(bytes))
}

/// One line of `systemctl list-units --plain --no-legend`, `UNIT LOAD ACTIVE SUB DESCRIPTION...`,
/// if it is a program unit under `prefix`. Anything else is ignored, so no other unit can be
/// listed or stopped.
fn parse_unit_line(prefix: &str, line: &str) -> Option<Program> {
    let mut words = line.split_whitespace();
    let unit = words.next()?;
    let (active, sub) = (words.nth(1)?, words.next()?);
    let rest = unit.strip_prefix(prefix)?.strip_suffix(".service")?;
    let (random, name) = rest.split_once('-')?;
    if random.len() != UNIT_RANDOM_BYTES * 2 || !program_name_ok(name) {
        return None;
    }
    let state = match (active, sub) {
        ("failed", _) => State::Failed,
        ("inactive", _) | (_, "exited") => State::Exited,
        _ => State::Running,
    };
    Some(Program {
        unit: unit.to_string(),
        name: name.to_string(),
        state,
    })
}

/// The finished units to clear before `name` can start: its own, then any others the cap needs.
pub(super) fn units_to_clear(loaded: &[Program], name: &str) -> Result<Vec<String>, DesktopError> {
    if loaded
        .iter()
        .any(|p| p.name == name && p.state == State::Running)
    {
        return Err(bad_input(&format!("program {name} is already running")));
    }
    let finished = |p: &&Program| p.state != State::Running;
    let (same, others): (Vec<&Program>, Vec<&Program>) =
        loaded.iter().filter(finished).partition(|p| p.name == name);
    let kept = loaded.len() - same.len();
    let over = (kept + 1).saturating_sub(MAX_PROGRAMS_PER_AGENT);
    if over > others.len() {
        return Err(bad_input(&format!(
            "at most {MAX_PROGRAMS_PER_AGENT} programs may run; stop one first"
        )));
    }
    let evicted = others.into_iter().take(over);
    Ok(same
        .into_iter()
        .chain(evicted)
        .map(|p| p.unit.clone())
        .collect())
}

pub(super) fn json_output(value: &Value) -> InputOutput {
    InputOutput {
        result: value.to_string().into_bytes(),
        content_type: CONTENT_TYPE_JSON,
    }
}

impl DesktopManager {
    /// Runs one of the exact [`token_verify::input::CONTROL_FREE_KINDS`], with no look at the
    /// display or the control lock.
    pub(super) async fn control_free_program_input(
        &self,
        id: &str,
        kind: &str,
        args: &[String],
    ) -> Result<InputOutput, DesktopError> {
        match (kind, args) {
            ("list_programs", []) => self.list_programs(id).await,
            ("program_logs", [name, lines]) => {
                let lines = parse_tail_lines(lines)?;
                self.program_logs(id, parse_name(name)?, lines).await
            }
            ("stop_program", [name]) => self.stop_program(id, parse_name(name)?).await,
            ("keep_program_awake", [n, m]) => self.keep_program_awake(id, n, m).await,
            _ => Err(bad_input("malformed input arguments")),
        }
    }

    /// Starts a program, unless its name is running or the agent is at the cap. Refused on the tcp
    /// transport, where units stay `AF_UNIX`-only with no relay, and unless the port limits read
    /// back, since a program could otherwise bind the relay's port.
    pub(super) async fn start_program(
        &self,
        id: &str,
        program: &StartProgram,
    ) -> Result<InputOutput, DesktopError> {
        self.check_can_start()?;
        let name = &program.name;
        let _guard = self.program_starts.lock().await;
        let loaded = self.loaded_programs(id).await?;
        for unit in units_to_clear(&loaded, name)? {
            self.stop_unit(&unit).await?;
        }
        self.launch_unit(id, program).await?;
        Ok(json_output(&json!({
            "name": name,
            "running": true,
            "log": self.log_file(&user_name(id), name),
            "ports": format!("{PROGRAM_PORT_MIN}-{PROGRAM_PORT_MAX}"),
        })))
    }

    pub(super) fn check_can_start(&self) -> Result<(), DesktopError> {
        if self.cfg.transport != Transport::Vsock {
            return Err(DesktopError::Policy(
                "programs need the vsock transport".into(),
            ));
        }
        if !ports_are_limited(&self.cfg.port_floor_path, &self.cfg.ephemeral_range_path) {
            return Err(DesktopError::Policy("the port floor is not set".into()));
        }
        Ok(())
    }

    /// Caps the slice and starts the program's unit.
    async fn launch_unit(&self, id: &str, program: &StartProgram) -> Result<(), DesktopError> {
        let (name, command) = (&program.name, &program.command);
        let shared = self.shared_agents.lock().unwrap().contains(id);
        let unit = program_unit_name(id, &random_hex()?, name);
        let cmd = self.program_unit_for(id, &unit, name, command, shared, program.mode)?;
        shared::run_ok(self.host.as_ref(), &self.agent_slice_limits(id)).await?;
        shared::run_ok(self.host.as_ref(), &self.program_slice_limits(id)).await?;
        let out = self.host.run(&cmd).await?;
        if out.ok() {
            return Ok(());
        }
        // The line holds the agent's command, and errors are logged.
        Err(DesktopError::CommandFailed {
            cmd: format!("systemd-run --unit={unit}"),
            status: out.status,
        })
    }

    /// The agent's loaded program units; none after a cold boot, which is a normal answer.
    pub(super) async fn loaded_programs(&self, id: &str) -> Result<Vec<Program>, DesktopError> {
        let prefix = unit_prefix(id);
        let pattern = format!("{prefix}*.service");
        let list = ["list-units", "--all", "--plain", "--no-legend", &pattern];
        let cmd = Cmd::new("systemctl", list);
        let out = self.host.run(&cmd).await?;
        if !out.ok() {
            return Err(DesktopError::CommandFailed {
                cmd: cmd.line(),
                status: out.status,
            });
        }
        let lines = out.stdout.lines();
        Ok(lines.filter_map(|l| parse_unit_line(&prefix, l)).collect())
    }

    /// Stops a unit and unloads it: a stop can leave it failed, which would keep it listed.
    pub(super) async fn stop_unit(&self, unit: &str) -> Result<(), DesktopError> {
        let stop = Cmd::new("systemctl", ["stop", unit]);
        let out = self.host.run(&stop).await?;
        if !out.ok() && out.status != SYSTEMCTL_NOT_LOADED {
            return Err(DesktopError::CommandFailed {
                cmd: stop.line(),
                status: out.status,
            });
        }
        // Exits non-zero when the stop already unloaded it, which is the goal.
        self.host
            .run(&Cmd::new("systemctl", ["reset-failed", unit]))
            .await?;
        Ok(())
    }

    async fn list_programs(&self, id: &str) -> Result<InputOutput, DesktopError> {
        let loaded = self.loaded_programs(id).await?;
        let programs: Vec<Value> = loaded
            .iter()
            .map(|p| json!({"name": p.name, "state": p.state.label()}))
            .collect();
        Ok(json_output(&json!({ "programs": programs })))
    }

    /// Stops the agent's own program called `name`. Reaches only units named as its programs, so
    /// never a desktop, an `exec` or another agent's program; an unknown name is refused.
    async fn stop_program(&self, id: &str, name: &str) -> Result<InputOutput, DesktopError> {
        let loaded = self.loaded_programs(id).await?;
        let named: Vec<&Program> = loaded.iter().filter(|p| p.name == name).collect();
        if named.is_empty() {
            return Err(bad_input(&format!("no program named {name}")));
        }
        for program in named {
            self.stop_unit(&program.unit).await?;
        }
        Ok(json_output(&json!({"name": name, "running": false})))
    }

    /// Whether the agent has a running program unit. Read-only, for the runtime's
    /// `ListAgentPrograms`; it needs no desktop, since a program outlives one.
    ///
    /// # Errors
    /// On an invalid agent, or when the units cannot be listed.
    pub async fn agent_has_running_programs(&self, agent_id: &str) -> Result<bool, DesktopError> {
        let id = validate_agent(agent_id)?;
        let loaded = self.loaded_programs(&id).await?;
        Ok(loaded.iter().any(|p| p.state == State::Running))
    }

    /// Stops all of an agent's programs; for runtime-initiated stops (idle, delete). An agent with
    /// none is already done. Waits for a start in progress: run between its checks and its
    /// `systemd-run`, this would miss the unit, and the program would outlive the stop.
    ///
    /// # Errors
    /// On an invalid agent, or when a unit cannot be listed or stopped.
    pub async fn stop_all_programs(&self, agent_id: &str) -> Result<(), DesktopError> {
        let id = validate_agent(agent_id)?;
        let _guard = self.program_starts.lock().await;
        for program in self.loaded_programs(&id).await? {
            self.stop_unit(&program.unit).await?;
        }
        Ok(())
    }
}
