//! The options of an `exec` (a working directory, a safe run, registry access) and the
//! `systemd-run` unit they select.

use super::exec::EXEC_UNIT_GRACE_S;
use super::input::{bad_input, slice_name, user_name};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::Cmd;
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
/// What a registries run takes out of the `exec` sandbox to set itself.
const REGISTRIES_REMOVED_PROPS: [&str; 1] = ["ReadWritePaths="];

/// How one `exec` unit differs from the plain one.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExecOpts {
    /// Absolute `--working-directory`; `None` is the agent's home.
    pub working_dir: Option<String>,
    /// The sandbox of the unit.
    pub mode: ExecMode,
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
        let dir = opts.working_dir.clone();
        let mut args: Vec<String> = vec![
            format!("--unit={unit}"),
            format!("--slice={}", slice_name(id)),
            format!("--uid={user}"),
            format!("--gid={user}"),
            "--collect".into(),
            "--quiet".into(),
            "--wait".into(),
            "--pipe".into(),
            format!(
                "--working-directory={}",
                dir.unwrap_or_else(|| self.home(&user))
            ),
        ];
        let runtime = format!("RuntimeMaxSec={}", timeout_s + EXEC_UNIT_GRACE_S);
        let on_display = !matches!(opts.mode, ExecMode::Safe(_));
        let display = on_display.then(|| format!("Environment=DISPLAY=:{display}"));
        let props = self.mode_props(&user, shared, &opts.mode);
        for p in props.into_iter().chain([runtime]).chain(display) {
            args.push("--property".into());
            args.push(p);
        }
        args.extend(["--".into(), "/bin/sh".into(), "-c".into(), command.into()]);
        Cmd::new("systemd-run", args)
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
