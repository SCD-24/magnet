//! The options of an `exec` (a working directory, a safe run, registry access) and the
//! `systemd-run` unit they select.

use super::exec::EXEC_UNIT_GRACE_S;
use super::input::{bad_input, slice_name, user_name};
use super::programs_unit::{
    pid_namespace_prefix_in, INIT_INTERPRETER, NAMESPACE_INIT, WRAPPER_CAPABILITIES,
};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::Cmd;
use crate::transport::Transport;
use token_verify::input::EXEC_NET_REGISTRIES;

/// Longest working directory of an `exec`, as the path after `~/`, in bytes.
const CWD_MAX_BYTES: usize = 1024;
/// The value of `exec`'s `safe` argument that asks for a safe run.
const SAFE_TRUE: &str = "true";
/// What a safe run takes out of the `exec` sandbox: the writable home (the overlay stands in
/// for it), the display, and every network rule (`PrivateNetwork=yes` replaces them).
const SAFE_REMOVED_PROPS: [&str; 8] = [
    "BindPaths=",
    "ReadWritePaths=",
    "Environment=HOME=",
    "Environment=XAUTHORITY=",
    "IPAddressDeny=",
    "IPAddressAllow=",
    "SocketBindDeny=",
    "Environment=HTTP_PROXY=",
];
/// `@debug` holds `ptrace` but not `process_vm_readv`/`process_vm_writev` (those are in `@ipc`, systemd
/// 257), so an unattended `exec` names them too.
const UNATTENDED_SYSCALL_FILTER: &str =
    "SystemCallFilter=~@debug process_vm_readv process_vm_writev";
/// `RestrictAddressFamilies` of an unattended unit on the vsock transport: IP only, no local
/// socket, the same as a program without a display.
const UNATTENDED_FAMILIES: &str = "RestrictAddressFamilies=AF_INET AF_INET6";
/// What a registries run takes out of the `exec` sandbox to set itself.
const REGISTRIES_REMOVED_PROPS: [&str; 1] = ["ReadWritePaths="];

/// How one `exec` unit differs from the plain one.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExecOpts {
    /// Absolute `--working-directory`; `None` is the agent's home.
    pub working_dir: Option<String>,
    /// The sandbox of the unit.
    pub mode: ExecMode,
    /// No user attends the task (the Guard's token says so): the unit gets no way to the
    /// desktop's X server ([`DesktopManager::unattended_x_fence`], #860 F3).
    pub unattended: bool,
}

/// The sandbox of an `exec` unit. A `Vec` holds the extra systemd properties of that mode.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum ExecMode {
    /// The desktop's sandbox.
    #[default]
    Plain,
    /// No network, no display, and the home replaced by what the properties mount.
    Safe(Vec<String>),
    /// The desktop's sandbox with the network and writable paths the properties set.
    Registries(Vec<String>),
}

/// The validated options of one `exec`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct ExecRequest {
    /// Working directory as the path after `~/`; `None` is the agent's home.
    pub(super) cwd_rel: Option<String>,
    /// Whether the run's writes are discarded.
    pub(super) safe: bool,
    /// Whether the run may reach the package registries.
    pub(super) registries: bool,
    /// Whether no user attends the task. Set from the Guard's token, never from the arguments.
    pub(super) unattended: bool,
}

/// Whether `cwd` is a usable path after `~/`: bounded, relative, without NUL, backslash or a
/// `..` segment, and naming something other than the home itself.
fn cwd_ok(cwd: &str) -> bool {
    cwd.len() <= CWD_MAX_BYTES
        && !cwd.starts_with('/')
        && !cwd.contains(['\0', '\\'])
        && !cwd.split('/').any(|segment| segment == "..")
        && cwd.split('/').any(|segment| !matches!(segment, "" | "."))
}

/// Whether `cwd` can stand inside a systemd property value: no whitespace, control character,
/// `:` or `,`.
fn cwd_fits_a_property(cwd: &str) -> bool {
    !cwd.chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, ':' | ','))
}

/// Validates the `[cwd, safe, net]` arguments of an `exec`: `cwd` the path after `~/` or empty,
/// `safe` `"true"` or empty, `net` [`EXEC_NET_REGISTRIES`] or empty. `safe` and `net` each need
/// `cwd` and never go together, and at least one of the three is set.
pub(super) fn parse(cwd: &str, safe: &str, net: &str) -> Result<ExecRequest, DesktopError> {
    let malformed = || bad_input("malformed input arguments");
    let safe = match safe {
        "" => false,
        SAFE_TRUE => true,
        _ => return Err(malformed()),
    };
    let registries = match net {
        "" => false,
        EXEC_NET_REGISTRIES => true,
        _ => return Err(malformed()),
    };
    let restricted = safe || registries;
    let ok = cwd_ok(cwd) && !(safe && registries) && (!restricted || cwd_fits_a_property(cwd));
    if !ok {
        return Err(malformed());
    }
    Ok(ExecRequest {
        cwd_rel: Some(cwd.to_string()),
        safe,
        registries,
        unattended: false,
    })
}

impl DesktopManager {
    /// The `systemd-run` invocation of one `exec` with `opts`. Public for the tests that pin its
    /// sandbox and the image tests that run it.
    #[must_use]
    #[allow(
        clippy::too_many_arguments,
        reason = "exec_unit's arguments plus the options"
    )]
    pub fn exec_unit_with(
        &self,
        id: &str,
        unit: &str,
        display: i32,
        command: &str,
        timeout_s: i64,
        shared: bool,
        opts: &ExecOpts,
    ) -> Cmd {
        let user = user_name(id);
        let dir = opts.working_dir.clone().unwrap_or_else(|| self.home(&user));
        let mut args: Vec<String> = vec![
            format!("--unit={unit}"),
            format!("--slice={}", slice_name(id)),
        ];
        // An unattended unit starts as root and becomes the agent inside its own PID namespace
        // ([`Self::unattended_argv`]), so it has no `--uid`, and the wrapper enters the folder.
        if !opts.unattended {
            args.extend([format!("--uid={user}"), format!("--gid={user}")]);
        }
        args.extend(
            ["--collect", "--quiet", "--wait", "--pipe"]
                .into_iter()
                .map(String::from),
        );
        if !opts.unattended {
            args.push(format!("--working-directory={dir}"));
        }
        let runtime = format!("RuntimeMaxSec={}", timeout_s + EXEC_UNIT_GRACE_S);
        let on_display = !matches!(opts.mode, ExecMode::Safe(_)) && !opts.unattended;
        let display = on_display.then(|| format!("Environment=DISPLAY=:{display}"));
        let mut props = self.mode_props(&user, shared, &opts.mode);
        if opts.unattended {
            self.unattended_x_fence(&user, &mut props);
        }
        for p in props.into_iter().chain([runtime]).chain(display) {
            args.push("--property".into());
            args.push(p);
        }
        args.push("--".into());
        if opts.unattended {
            args.extend(Self::unattended_argv(&user, &dir, command, shared));
        } else {
            args.extend(["/bin/sh".into(), "-c".into(), command.into()]);
        }
        Cmd::new("systemd-run", args)
    }

    /// Takes an unattended unit's way to the desktop's X server out of `props` (#860 F3): no
    /// `XAUTHORITY` (and, with the unit's `DISPLAY` left out, no display), the run directory that
    /// holds the cookie and the X socket made inaccessible, and, where the unit has IP families
    /// (vsock), no `AF_UNIX`, so a cookie the agent copied earlier cannot open a socket either.
    /// On the tcp transport the only family is `AF_UNIX` and stays, so the fence there is the
    /// missing environment, the hidden run directory and the PID namespace below.
    ///
    /// The agent's own desktop processes run as the same uid, so `/proc/<pid>/root` and `ptrace`
    /// would reach the run directory and the X connection past `InaccessiblePaths`. The unit
    /// therefore gets its own PID namespace with a fresh `/proc` (as a job has,
    /// [`Self::unattended_argv`]) and `SystemCallFilter=~@debug process_vm_readv process_vm_writev` (no `ptrace`, no
    /// cross-process memory access). Not a boundary
    /// against a signed-in browser's own debug port on loopback.
    fn unattended_x_fence(&self, user: &str, props: &mut Vec<String>) {
        let run_dir = self.run_dir(user);
        props.retain(|p| !p.starts_with("Environment=XAUTHORITY="));
        for p in props
            .iter_mut()
            .filter(|p| p.starts_with("ReadWritePaths="))
        {
            let kept: Vec<&str> = p["ReadWritePaths=".len()..]
                .split(' ')
                .filter(|path| *path != run_dir)
                .collect();
            *p = format!("ReadWritePaths={}", kept.join(" "));
        }
        props.push(format!("InaccessiblePaths={run_dir}"));
        props.extend([
            UNATTENDED_SYSCALL_FILTER.into(),
            // A filtered call fails with EPERM; without this the default kills the process with
            // SIGSYS, so a tool that probes `ptrace` (a debugger, `strace`) would die, not fail.
            "SystemCallErrorNumber=EPERM".into(),
            format!("CapabilityBoundingSet={WRAPPER_CAPABILITIES}"),
            format!("Environment=USER={user} LOGNAME={user}"),
        ]);
        if self.cfg.transport == Transport::Vsock {
            props.retain(|p| !p.starts_with("RestrictAddressFamilies="));
            props.push(UNATTENDED_FAMILIES.into());
        }
    }

    /// What an unattended unit executes: into a new PID namespace with its own `/proc`, then the
    /// namespace's init ([`NAMESPACE_INIT`], which passes on the command's exit status), then a
    /// shell that enters `dir`, as the agent, and runs `command`. The same wrapper as `run_job`'s,
    /// [`pid_namespace_prefix_in`]; with `shared` the agent keeps the `shared` group for `/shared`.
    fn unattended_argv(user: &str, dir: &str, command: &str, shared: bool) -> Vec<String> {
        let init = [INIT_INTERPRETER, "-e", NAMESPACE_INIT, "--"].map(String::from);
        let enter = [
            "/bin/sh",
            "-c",
            r#"cd -- "$1" || exit 1; exec /bin/sh -c "$2""#,
            "sh",
            dir,
            command,
        ]
        .map(String::from);
        // systemd expands `${VAR}` and `$$` in the argv it runs; `$$` passes one `$` through.
        pid_namespace_prefix_in(user, shared)
            .into_iter()
            .chain(init.into_iter().chain(enter).map(|a| a.replace('$', "$$")))
            .collect()
    }

    /// The sandbox of an `exec` unit in `mode`, before its runtime limit and display.
    fn mode_props(&self, user: &str, shared: bool, mode: &ExecMode) -> Vec<String> {
        let mut props = self.sandbox_props(user, shared);
        let (removed, extra): (&[&str], &[String]) = match mode {
            ExecMode::Plain => return props,
            ExecMode::Safe(extra) => (&SAFE_REMOVED_PROPS, extra),
            ExecMode::Registries(extra) => (&REGISTRIES_REMOVED_PROPS, extra),
        };
        props.retain(|p| !removed.iter().any(|r| p.starts_with(r)));
        if matches!(mode, ExecMode::Safe(_)) {
            props.push("PrivateNetwork=yes".into());
        }
        props.extend(extra.iter().cloned());
        props
    }
}

#[cfg(test)]
#[path = "exec_opts_tests.rs"]
mod tests;
