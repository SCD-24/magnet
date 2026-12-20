use std::time::Duration;

use serde_json::json;

use super::input::{user_name, InputOutput};
use super::programs::{json_output, PROGRAM_PORT_MAX, PROGRAM_PORT_MIN};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, HostError, Limits};
use crate::shared;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Mode {
    Plain,
    Own,
    Desktop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Screen {
    None,
    Own,
    Desktop(i32),
}

pub(super) const LOG_DIR: &str = ".magnet-programs";
pub(super) const LOG_SEGMENT_BYTES: u32 = 4 * 1024 * 1024;
pub(super) const WRAPPER_CAPABILITIES: &str = "CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SETPCAP";
pub(super) const LOG_READ_MAX_BYTES: usize = 256 * 1024;
const LOG_READ_STDERR_MAX_BYTES: usize = 4 * 1024;
const LOG_READ_LIMITS: Limits = Limits {
    timeout: Duration::from_secs(5),
    max_stdout: LOG_READ_MAX_BYTES,
    max_stderr: LOG_READ_STDERR_MAX_BYTES,
};
pub(super) const FENCED_SYSCALL_FILTER: &str =
    "SystemCallFilter=~@debug process_vm_readv process_vm_writev";
pub(super) const FENCED_SYSCALL_ERRNO: &str = "SystemCallErrorNumber=EPERM";
pub(super) const REPLACED_PROPS: [&str; 6] = [
    "MemoryMax=",
    "TasksMax=",
    "ReadWritePaths=",
    "RestrictAddressFamilies=",
    "SocketBindDeny=",
    "Environment=XAUTHORITY=",
];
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
const X_TCP_PORT: u16 = 6_000;
const FIRST_PROGRAM_DISPLAY: u16 = PROGRAM_PORT_MIN - X_TCP_PORT;
const PROGRAM_DISPLAYS: u16 = PROGRAM_PORT_MAX - PROGRAM_PORT_MIN + 1;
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
pub(super) const INIT_INTERPRETER: &str = "/usr/bin/perl";
pub(super) const NAMESPACE_INIT: &str = r"my $runner = fork // exit 1;
exec { $ARGV[0] } @ARGV or exit 127 unless $runner;
my $status = 256;
while ((my $pid = wait) > 0) { $status = $? if $pid == $runner }
exit($status & 127 ? 128 + ($status & 127) : $status >> 8);
";
const LOG_READER: &str = r#"cat -- "$1.1" "$1" 2>/dev/null | tail -n "$2" | tail -c "$3""#;

pub(super) fn unit_prefix(lower_id: &str) -> String {
    format!("magnet-prog-{lower_id}-")
}

#[must_use]
pub fn program_unit_name(lower_id: &str, random: &str, name: &str) -> String {
    format!("{}{random}-{name}", unit_prefix(lower_id))
}

pub(super) fn pid_namespace_prefix(user: &str) -> Vec<String> {
    pid_namespace_prefix_in(user, false)
}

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

    fn program_exec(&self, user: &str, name: &str, command: &str, display: bool) -> Vec<String> {
        let segment = LOG_SEGMENT_BYTES.to_string();
        let home = self.home(user);
        let log_dir = format!("{home}/{LOG_DIR}");
        let log_file = self.log_file(user, name);
        let mut argv = pid_namespace_prefix(user);
        let init = [INIT_INTERPRETER, "-e", NAMESPACE_INIT, "--"].map(String::from);
        let wrapped = [command, &log_dir, &log_file, &segment, &home].map(String::from);
        let program_argv = init.into_iter().chain(runner_argv(display)).chain(wrapped);
        argv.extend(program_argv.map(|a| a.replace('$', "$$")));
        argv
    }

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
            "RestrictAddressFamilies=AF_INET AF_INET6".into(),
        ]
    }

    pub(super) fn log_file(&self, user: &str, name: &str) -> String {
        format!("{}/{LOG_DIR}/{name}.log", self.home(user))
    }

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
