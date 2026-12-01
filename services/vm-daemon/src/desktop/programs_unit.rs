//! The unit of a background program (its sandbox, limits and log wrapper) and the reading of its
//! log. See `programs.rs`.

use std::time::Duration;

use serde_json::json;

use super::input::{user_name, InputOutput};
use super::programs::{json_output, PROGRAM_PORT_MAX, PROGRAM_PORT_MIN};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, HostError, Limits};
use crate::shared;

/// The display a `start_program` asks for: none, a hidden one of its own, or the agent's desktop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Mode {
    Plain,
    Own,
    Desktop,
}

/// What a program unit's X clients reach: no display, its own hidden one ([`DISPLAY_WRAPPER`]),
/// or the agent's desktop on the display number held.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Screen {
    /// No display.
    None,
    /// The program's own hidden, TCP-only display.
    Own,
    /// The agent's desktop, on display `:n`.
    Desktop(i32),
}

/// Log directory in the agent's home.
pub(super) const LOG_DIR: &str = ".magnet-programs";
/// Size of one log file. The older one is kept as `<name>.log.1`, so a program holds at most
/// twice this on disk.
pub(super) const LOG_SEGMENT_BYTES: u32 = 4 * 1024 * 1024;
/// All the unit's wrapper needs: to make the namespaces and mount `/proc`, and to drop to the agent.
pub(super) const WRAPPER_CAPABILITIES: &str = "CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SETPCAP";
/// Bytes of log one `program_logs` returns; at most 6 times this once escaped as JSON, which fits
/// `RESULT_MAX_BYTES`.
pub(super) const LOG_READ_MAX_BYTES: usize = 256 * 1024;
const LOG_READ_STDERR_MAX_BYTES: usize = 4 * 1024;
const LOG_READ_LIMITS: Limits = Limits {
    timeout: Duration::from_secs(5),
    max_stdout: LOG_READ_MAX_BYTES,
    max_stderr: LOG_READ_STDERR_MAX_BYTES,
};
/// The syscall filter of a unit that has no way to the desktop's X server and must not reach the
/// desktop's processes (an unattended `exec`, a job). `@debug` holds `ptrace` but not
/// `process_vm_readv`/`process_vm_writev` (those are in `@ipc`, systemd 257), so they are named.
pub(super) const FENCED_SYSCALL_FILTER: &str =
    "SystemCallFilter=~@debug process_vm_readv process_vm_writev";
/// A filtered call fails with EPERM; the default would kill the process with SIGSYS, so a tool
/// that probes `ptrace` (a debugger, `strace`) would die, not fail.
pub(super) const FENCED_SYSCALL_ERRNO: &str = "SystemCallErrorNumber=EPERM";
/// What [`DesktopManager::program_props`] takes out of the `exec` sandbox to set itself.
pub(super) const REPLACED_PROPS: [&str; 6] = [
    "MemoryMax=",
    "TasksMax=",
    "ReadWritePaths=",
    "RestrictAddressFamilies=",
    "SocketBindDeny=",
    "Environment=XAUTHORITY=",
];
/// Runs the command with its output going to the log. Written to run as the agent inside the unit:
/// root must never open a path the agent controls, or a symlink would make it append anywhere.
/// `$1` command, `$2` log directory, `$3` log file, `$4` segment size, `$5` home. The command's exit status
/// comes back through fd 3. Past a failed log write the output is drained, never left to SIGPIPE.
/// `stdbuf`: `head` buffers its output otherwise, and a running server's log would stay empty.
pub(super) const PROGRAM_WRAPPER: &str = r#"cd -- "$5" || exit 1
mkdir -p -- "$2"
rm -f -- "$3.1"
rc=$({ { /bin/sh -c "$1" 2>&1 3>&-; echo "$?" >&3; } | {
  exec 3>&-
  while :; do
    stdbuf -o0 head -c "$4" >"$3"
    [ "$(wc -c <"$3" || echo 0)" -ge "$4" ] || break
    mv -f -- "$3" "$3.1"
  done
  cat >/dev/null
}; } 3>&1)
[ -n "$rc" ] && exit "$rc"
exit 1
"#;
/// X's TCP port of display 0; display `n` listens on this plus `n`.
const X_TCP_PORT: u16 = 6_000;
/// First display number of a program's own display: its port is the bottom of the program range,
/// the only ports the agent's uid may bind.
const FIRST_PROGRAM_DISPLAY: u16 = PROGRAM_PORT_MIN - X_TCP_PORT;
/// How many display numbers keep the display's port inside the program range.
const PROGRAM_DISPLAYS: u16 = PROGRAM_PORT_MAX - PROGRAM_PORT_MIN + 1;
/// Starts a program's own hidden display, runs [`PROGRAM_WRAPPER`] on it, and stops the display
/// when that returns. Runs as the agent in the unit. `$1` the program wrapper, `$2` the first
/// display number, `$3` how many there are, then the program wrapper's arguments. The display is
/// TCP only, as the unit cannot create `AF_UNIX` sockets: neither Xvfb nor the program can reach
/// the agent's desktop, whose Xvfb listens on unix sockets only (`-nolisten tcp`). Loopback is
/// shared with other agents, so the server takes only a fresh cookie, kept in the unit's private
/// `/tmp` and never in an argv; the wildcard entry matches the `127.0.0.1` the program connects
/// to. A taken port fails Xvfb, so up to 8 random numbers are tried; with none, the program does
/// not run and its log says why. A program that forks into the background loses its display when
/// its main process ends.
pub(super) const DISPLAY_WRAPPER: &str = r#"wrapper=$1 first=$2 count=$3
shift 3
auth=$(mktemp) && ready=$(mktemp -u) && mkfifo -m 600 -- "$ready" || exit 1
xvfb= tries=0
while [ -z "$xvfb" ] && [ "$tries" -lt 8 ]; do
  tries=$((tries + 1))
  n=$((first + $(od -An -N2 -tu2 /dev/urandom) % count))
  len=$(printf '\\%03o' "${#n}")
  { printf "\377\377\000\000\000$len%s\000\022MIT-MAGIC-COOKIE-1\000\020" "$n"
    head -c 16 /dev/urandom; } >"$auth" || exit 1
  Xvfb ":$n" -screen 0 1280x800x24 -listen tcp -nolisten unix -nolisten local -auth "$auth" \
    -displayfd 5 5>"$ready" >/dev/null 2>&1 &
  xvfb=$!
  read -r shown <"$ready" || shown=
  [ "$shown" = "$n" ] || { wait "$xvfb"; xvfb=; }
done
if [ -n "$xvfb" ]; then
  DISPLAY="127.0.0.1:$n" XAUTHORITY="$auth" /bin/sh -c "$wrapper" program "$@"
  rc=$?
  kill "$xvfb" 2>/dev/null
  wait "$xvfb"
  exit "$rc"
fi
shift
exec /bin/sh -c "$wrapper" program 'echo "the display did not start" >&2; exit 1' "$@"
"#;
/// The interpreter of [`NAMESPACE_INIT`]. Part of the image: `perl-base` is essential in Debian.
pub(super) const INIT_INTERPRETER: &str = "/usr/bin/perl";
/// PID 1 of the namespace, whose arguments are the [`PROGRAM_WRAPPER`] line. When PID 1 exits the
/// kernel kills the namespace, so it stays until `wait` says it has no child left: every orphan is
/// its child, so that means no process is left, however the program backgrounded itself. The same
/// `wait` reaps those orphans at once, and zombies would otherwise use up `TasksMax`. It exits with
/// the wrapper's status, whatever ended last. It blocks, so an idle program costs no CPU, and it
/// never forks after the first line. A `dash` PID 1 cannot do this: its `wait` takes known jobs
/// only, so it would have to poll with a forked `sleep`, and at `TasksMax` a failed fork ends the
/// shell, and so the whole program.
pub(super) const NAMESPACE_INIT: &str = r"my $runner = fork // exit 1;
exec { $ARGV[0] } @ARGV or exit 127 unless $runner;
my $status = 256;
while ((my $pid = wait) > 0) { $status = $? if $pid == $runner }
exit($status & 127 ? 128 + ($status & 127) : $status >> 8);
";
/// Reads a log's newest lines; runs as the agent. `$1` log file, `$2` lines, `$3` bytes.
const LOG_READER: &str = r#"cat -- "$1.1" "$1" 2>/dev/null | tail -n "$2" | tail -c "$3""#;

pub(super) fn unit_prefix(lower_id: &str) -> String {
    format!("magnet-prog-{lower_id}-")
}

/// The unit (no `.service`) of one start of a program. Never matches `magnet-desktop-`, which the
/// display scan reads. Public for the image tests.
#[must_use]
pub fn program_unit_name(lower_id: &str, random: &str, name: &str) -> String {
    format!("{}{random}-{name}", unit_prefix(lower_id))
}

/// What the unit runs before the program. systemd 252 has no `PrivatePIDs`, so the unit starts as
/// root with only [`WRAPPER_CAPABILITIES`], makes the PID namespace and its `/proc`, and `setpriv`
/// becomes the agent with no capabilities at all, in any set, before the program runs. Only the
/// `unshare` parent stays root: it waits for the namespace's first process, [`NAMESPACE_INIT`], and
/// passes on its exit status, and the program cannot see it. A setuid clears `--kill-child`'s signal, so stopping
/// relies on the unit's cgroup: every process gets SIGTERM, then SIGKILL at the stop timeout.
pub(super) fn pid_namespace_prefix(user: &str) -> Vec<String> {
    pid_namespace_prefix_in(user, false)
}

/// [`pid_namespace_prefix`] for an agent that may also be in the `shared` group (`shared`): the
/// drop keeps that one supplementary group, so `/shared` stays usable, and no other.
pub(super) fn pid_namespace_prefix_in(user: &str, shared: bool) -> Vec<String> {
    let groups = if shared {
        format!("--groups={user},{}", shared::SHARED_GROUP)
    } else {
        "--clear-groups".to_string()
    };
    [
        "/usr/bin/unshare",
        "--pid",
        "--fork",
        "--mount-proc",
        "--kill-child",
        "/usr/bin/setpriv",
        &format!("--reuid={user}"),
        &format!("--regid={user}"),
        &groups,
        "--inh-caps=-all",
        "--bounding-set=-all",
        "--no-new-privs",
        "--",
    ]
    .map(String::from)
    .to_vec()
}

/// What the namespace's init runs: the log wrapper, behind the display wrapper when the program
/// has a display of its own. The log wrapper's arguments follow.
pub(super) fn runner_argv(display: bool) -> Vec<String> {
    let mut argv = vec!["/bin/sh".to_string(), "-c".into()];
    if display {
        let (first, count) = (
            FIRST_PROGRAM_DISPLAY.to_string(),
            PROGRAM_DISPLAYS.to_string(),
        );
        argv.extend([
            DISPLAY_WRAPPER.into(),
            "display".into(),
            PROGRAM_WRAPPER.into(),
            first,
            count,
        ]);
    } else {
        argv.extend([PROGRAM_WRAPPER.into(), "program".into()]);
    }
    argv
}

fn logs_output(name: &str, stdout: &[u8]) -> InputOutput {
    let text = String::from_utf8_lossy(stdout);
    json_output(&json!({
        "name": name,
        "lines": text.lines().collect::<Vec<_>>(),
        "truncated": stdout.len() >= LOG_READ_MAX_BYTES,
    }))
}

impl DesktopManager {
    /// The `systemd-run` invocation of one program. Public for the tests that pin its sandbox and
    /// the image tests that run it.
    #[must_use]
    pub fn program_unit(
        &self,
        id: &str,
        unit: &str,
        name: &str,
        command: &str,
        shared: bool,
    ) -> Cmd {
        self.program_unit_on(id, unit, name, command, shared, Screen::None)
    }

    /// [`Self::program_unit`] on `screen`. Its own display keeps the sandbox; the desktop opens
    /// the run directory and `AF_UNIX`, and moves the unit under the agent slice with its own cap.
    #[must_use]
    pub fn program_unit_on(
        &self,
        id: &str,
        unit: &str,
        name: &str,
        command: &str,
        shared: bool,
        screen: Screen,
    ) -> Cmd {
        let user = user_name(id);
        let (slice, memory) = self.program_cgroup(id, screen);
        let mut args: Vec<String> = vec![
            format!("--unit={unit}"),
            format!("--slice={slice}"),
            format!("--description=program {name}"),
            "--quiet".into(),
        ];
        for p in self.program_props(&user, shared, screen, &memory) {
            args.push("--property".into());
            args.push(p);
        }
        args.push("--".into());
        args.extend(self.program_exec(&user, name, command, screen == Screen::Own));
        Cmd::new("systemd-run", args)
    }

    /// [`Self::program_unit_on`] for a start in `mode`. Desktop mode needs the agent's desktop.
    pub(super) fn program_unit_for(
        &self,
        id: &str,
        unit: &str,
        name: &str,
        command: &str,
        shared: bool,
        mode: Mode,
    ) -> Result<Cmd, DesktopError> {
        let screen = match mode {
            Mode::Plain => Screen::None,
            Mode::Own => Screen::Own,
            Mode::Desktop => Screen::Desktop(self.displays.of(id).ok_or_else(|| {
                DesktopError::Policy("a desktop program needs a running desktop".into())
            })?),
        };
        Ok(self.program_unit_on(id, unit, name, command, shared, screen))
    }

    /// What the unit executes: into the namespace, then the init, the wrappers and the command.
    fn program_exec(&self, user: &str, name: &str, command: &str, display: bool) -> Vec<String> {
        let segment = LOG_SEGMENT_BYTES.to_string();
        let home = self.home(user);
        let log_dir = format!("{home}/{LOG_DIR}");
        let log_file = self.log_file(user, name);
        let mut argv = pid_namespace_prefix(user);
        let init = [INIT_INTERPRETER, "-e", NAMESPACE_INIT, "--"].map(String::from);
        let wrapped = [command, &log_dir, &log_file, &segment, &home].map(String::from);
        let program_argv = init.into_iter().chain(runner_argv(display)).chain(wrapped);
        // systemd expands `${VAR}` and `$$` in the argv it runs; `$$` passes one `$` through.
        argv.extend(program_argv.map(|a| a.replace('$', "$$")));
        argv
    }

    /// The `exec` sandbox with what a program must not have taken out, then its own limits.
    fn program_props(&self, user: &str, shared: bool, screen: Screen, memory: &str) -> Vec<String> {
        let mut writable = self.home(user);
        if shared {
            writable.push(' ');
            writable.push_str(shared::SHARED_PATH);
        }
        let mut props = self.sandbox_props(user, shared);
        props.retain(|p| !REPLACED_PROPS.iter().any(|r| p.starts_with(r)));
        props.push(format!("ReadWritePaths={writable}"));
        props.extend(self.display_access(user, screen));
        props.extend([
            FENCED_SYSCALL_FILTER.into(),
            FENCED_SYSCALL_ERRNO.into(),
            format!("CapabilityBoundingSet={WRAPPER_CAPABILITIES}"),
            format!("Environment=USER={user} LOGNAME={user}"),
        ]);
        props.extend(self.program_limits(screen, memory));
        props
    }

    /// How the unit reaches X. Shut out by default; on the desktop, its display, the cookie in the
    /// run directory (read-only under `ProtectSystem=strict`) and `AF_UNIX`, since the desktop's
    /// Xvfb listens on unix sockets only.
    pub(super) fn display_access(&self, user: &str, screen: Screen) -> Vec<String> {
        if let Screen::Desktop(display) = screen {
            return vec![
                "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6".into(),
                format!("Environment=DISPLAY=:{display}"),
                format!("Environment=XAUTHORITY={}", self.xauthority(user)),
            ];
        }
        vec![
            format!("InaccessiblePaths={}", self.run_dir(user)),
            // No AF_UNIX for socket(): no abstract X socket, path socket or session bus, even with
            // a copied cookie. socketpair() is not affected.
            "RestrictAddressFamilies=AF_INET AF_INET6".into(),
        ]
    }

    pub(super) fn log_file(&self, user: &str, name: &str) -> String {
        format!("{}/{LOG_DIR}/{name}.log", self.home(user))
    }

    /// The newest lines of a program's log, read with the agent's uid so that a symlink in its home
    /// gives it nothing it could not read anyway. The uid comes from the home, because after a VM
    /// reset the user may not exist yet while the logs do.
    pub(super) async fn program_logs(
        &self,
        id: &str,
        name: &str,
        lines: i64,
    ) -> Result<InputOutput, DesktopError> {
        let user = user_name(id);
        let empty = json!({"name": name, "lines": [], "truncated": false});
        let Some(uid) = self.home_owner(&user).await? else {
            return Ok(json_output(&empty));
        };
        let cmd = self.log_read(uid, &user, name, lines);
        let out = self.host.run_limited(&cmd, &LOG_READ_LIMITS).await?;
        if out.timed_out {
            return Err(DesktopError::Host(HostError(
                "program_logs timed out".into(),
            )));
        }
        Ok(logs_output(name, &out.stdout))
    }

    fn log_read(&self, uid: u32, user: &str, name: &str, lines: i64) -> Cmd {
        let log = self.log_file(user, name);
        let (lines, max) = (lines.to_string(), LOG_READ_MAX_BYTES.to_string());
        let (set_uid, set_gid) = (format!("--reuid={uid}"), format!("--regid={uid}"));
        Cmd::new(
            "setpriv",
            [
                set_uid.as_str(),
                &set_gid,
                "--clear-groups",
                "--no-new-privs",
                "--",
                "env",
                "-i",
                "/bin/sh",
                "-c",
                LOG_READER,
                "program",
                &log,
                &lines,
                &max,
            ],
        )
    }
}
