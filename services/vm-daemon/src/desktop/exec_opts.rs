use super::exec::EXEC_UNIT_GRACE_S;
use super::input::{bad_input, slice_name, user_name};
use super::programs_unit::{
    pid_namespace_prefix_in, FENCED_SYSCALL_ERRNO, FENCED_SYSCALL_FILTER, INIT_INTERPRETER,
    NAMESPACE_INIT, WRAPPER_CAPABILITIES,
};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::Cmd;
use crate::transport::Transport;
use token_verify::input::EXEC_NET_REGISTRIES;

const CWD_MAX_BYTES: usize = 1024;
const SAFE_TRUE: &str = "true";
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
const UNATTENDED_FAMILIES: &str = "RestrictAddressFamilies=AF_INET AF_INET6";
const REGISTRIES_REMOVED_PROPS: [&str; 1] = ["ReadWritePaths="];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExecOpts {
    pub working_dir: Option<String>,
    pub mode: ExecMode,
    pub unattended: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum ExecMode {
    #[default]
    Plain,
    Safe(Vec<String>),
    Registries(Vec<String>),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct ExecRequest {
    pub(super) cwd_rel: Option<String>,
    pub(super) safe: bool,
    pub(super) registries: bool,
    pub(super) unattended: bool,
}

fn cwd_ok(cwd: &str) -> bool {
    cwd.len() <= CWD_MAX_BYTES
        && !cwd.starts_with('/')
        && !cwd.contains(['\0', '\\'])
        && !cwd.split('/').any(|segment| segment == "..")
        && cwd.split('/').any(|segment| !matches!(segment, "" | "."))
}

fn cwd_fits_a_property(cwd: &str) -> bool {
    !cwd.chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, ':' | ','))
}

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
            FENCED_SYSCALL_FILTER.into(),
            FENCED_SYSCALL_ERRNO.into(),
            format!("CapabilityBoundingSet={WRAPPER_CAPABILITIES}"),
            format!("Environment=USER={user} LOGNAME={user}"),
        ]);
        if self.cfg.transport == Transport::Vsock {
            props.retain(|p| !p.starts_with("RestrictAddressFamilies="));
            props.push(UNATTENDED_FAMILIES.into());
        }
    }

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
        pid_namespace_prefix_in(user, shared)
            .into_iter()
            .chain(init.into_iter().chain(enter).map(|a| a.replace('$', "$$")))
            .collect()
    }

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
