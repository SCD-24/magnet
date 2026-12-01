//! `run_job`: a named command that runs to completion in the background.
//!
//! A job is a background program (see `programs.rs`) with an end: its unit has the same name
//! prefix, sandbox, PID namespace and log wrapper, so listing, logs and stopping see it as a
//! program. It differs in what bounds it: the limits of an `exec` unit, a `RuntimeMaxSec` of its
//! minutes, and no network at all unless it asked for the package registries. Its description,
//! `job <name>`, is what tells it from a program.

use std::collections::HashSet;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use serde_json::{json, Value};
use token_verify::input::{
    program_name_ok, EXEC_NET_REGISTRIES, PROGRAM_COMMAND_MAX_CHARS, RUN_JOB_MINUTES_CODEC_MAX,
    RUN_JOB_MINUTES_MIN,
};

use super::input::{bad_input, slice_name, user_name, InputOutput};
use super::programs::{json_output, random_hex, units_to_clear};
use super::programs_unit::{
    pid_namespace_prefix, program_unit_name, runner_argv, unit_prefix, Screen,
    FENCED_SYSCALL_ERRNO, FENCED_SYSCALL_FILTER, INIT_INTERPRETER, LOG_DIR, LOG_SEGMENT_BYTES,
    NAMESPACE_INIT, REPLACED_PROPS, WRAPPER_CAPABILITIES,
};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::Cmd;
use crate::shared;
use crate::sync::safe_fs;

/// Longest working directory of a job, as the path after `~/`, in bytes.
const CWD_MAX_BYTES: usize = 1024;
/// Seconds in one of a job's minutes.
const SECONDS_PER_MINUTE: i64 = 60;
/// The first word of a job unit's description; the job's name is the second and last.
const JOB_DESCRIPTION: &str = "job";
/// What a job without the registries takes out of the program sandbox: `PrivateNetwork=yes`
/// replaces every network rule.
const NO_NETWORK_REMOVED_PROPS: [&str; 4] = [
    "IPAddressDeny=",
    "IPAddressAllow=",
    "SocketBindDeny=",
    "Environment=HTTP_PROXY=",
];

/// A validated `run_job`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunJob {
    /// Name of the job, a valid program name.
    pub name: String,
    /// The `sh -c` command.
    pub command: String,
    /// Minutes the job may run before it is stopped.
    pub minutes: i64,
    /// Working directory as the path after `~/`; `None` is the agent's home.
    pub cwd_rel: Option<String>,
    /// Whether the job may reach the package registries.
    pub registries: bool,
    /// Whether no user attends the task. Set from the Guard's token, never from the arguments;
    /// the unit does not depend on it yet (a job always has the fence), the companion-user
    /// change (#860) will.
    pub unattended: bool,
}

/// Whether `command` has 1 to [`PROGRAM_COMMAND_MAX_CHARS`] characters and no NUL.
fn command_ok(command: &str) -> bool {
    (1..=PROGRAM_COMMAND_MAX_CHARS).contains(&command.chars().count()) && !command.contains('\0')
}

/// The minutes of a job: plain decimal digits within the codec's range.
fn parse_minutes(minutes: &str) -> Option<i64> {
    minutes
        .chars()
        .all(|c| c.is_ascii_digit())
        .then(|| minutes.parse::<i64>().ok())
        .flatten()
        .filter(|m| (RUN_JOB_MINUTES_MIN..=RUN_JOB_MINUTES_CODEC_MAX).contains(m))
}

/// Whether `cwd` is empty or a usable path after `~/`: bounded, relative, without NUL, backslash
/// or a `..` segment, and naming something other than the home itself.
fn cwd_ok(cwd: &str) -> bool {
    cwd.len() <= CWD_MAX_BYTES
        && !cwd.starts_with('/')
        && !cwd.contains(['\0', '\\'])
        && !cwd.split('/').any(|segment| segment == "..")
        && (cwd.is_empty() || cwd.split('/').any(|segment| !matches!(segment, "" | ".")))
}

/// Whether `cwd` can stand inside a systemd property value: no whitespace, control character,
/// `:` or `,`.
fn cwd_fits_a_property(cwd: &str) -> bool {
    !cwd.chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, ':' | ','))
}

/// Whether `rel` under `home` is a directory owned by `uid` with no symlink anywhere in its path.
fn is_dir_of(home: &str, rel: &str, uid: u32) -> bool {
    matches!(
        safe_fs::open_read(Path::new(home), rel),
        Ok(Some(opened)) if opened.is_dir && opened.uid == uid
    )
}

/// [`is_dir_of`] for the agent, taken to be the owner of `home` itself (read without following
/// a link); false with no home.
fn is_agent_dir(home: &str, rel: &str) -> bool {
    std::fs::symlink_metadata(home).is_ok_and(|owner| is_dir_of(home, rel, owner.uid()))
}

/// Validates `run_job`'s `[name, command, minutes, cwd_rel, net]`.
pub(super) fn parse(args: &[String]) -> Result<RunJob, DesktopError> {
    let malformed = || bad_input("malformed input arguments");
    let [name, command, minutes, cwd, net] = args else {
        return Err(malformed());
    };
    let registries = match net.as_str() {
        "" => false,
        EXEC_NET_REGISTRIES => true,
        _ => return Err(malformed()),
    };
    let minutes = parse_minutes(minutes).ok_or_else(malformed)?;
    // The registries are bound to a folder, which then stands in a property of the unit.
    let net_ok = !registries || (!cwd.is_empty() && cwd_fits_a_property(cwd));
    if !program_name_ok(name) || !command_ok(command) || !cwd_ok(cwd) || !net_ok {
        return Err(malformed());
    }
    Ok(RunJob {
        name: name.clone(),
        command: command.clone(),
        minutes,
        cwd_rel: (!cwd.is_empty()).then(|| cwd.clone()),
        registries,
        unattended: false,
    })
}

/// The name of the job behind one line of `systemctl list-units --plain --no-legend`,
/// `UNIT LOAD ACTIVE SUB DESCRIPTION...`: a unit under `prefix` described exactly `job <name>`
/// and carrying that name. Any other line, a program's included, is `None`.
fn job_name_of<'a>(prefix: &str, line: &'a str) -> Option<&'a str> {
    let mut words = line.split_whitespace();
    let unit = words.next()?;
    let mut description = words.skip(3);
    let (kind, name) = (description.next()?, description.next()?);
    let rest = unit.strip_prefix(prefix)?.strip_suffix(".service")?;
    let (_, unit_name) = rest.split_once('-')?;
    let is_job = kind == JOB_DESCRIPTION && description.next().is_none() && unit_name == name;
    is_job.then_some(name)
}

impl DesktopManager {
    /// The `systemd-run` invocation of one job. `net_props` are the properties of
    /// [`Self::registries_props`], used only when the job asked for the registries. Public for
    /// the tests that pin its sandbox and the image tests that run it.
    #[must_use]
    pub fn job_unit(
        &self,
        id: &str,
        unit: &str,
        job: &RunJob,
        shared: bool,
        net_props: &[String],
    ) -> Cmd {
        let user = user_name(id);
        let mut args: Vec<String> = vec![
            format!("--unit={unit}"),
            format!("--slice={}", slice_name(id)),
            format!("--description={JOB_DESCRIPTION} {}", job.name),
            "--quiet".into(),
        ];
        let mut props = self.job_sandbox(&user, shared);
        props.push(format!(
            "RuntimeMaxSec={}",
            job.minutes.saturating_mul(SECONDS_PER_MINUTE)
        ));
        for p in self.job_network(&user, job, shared, props, net_props) {
            args.push("--property".into());
            args.push(p);
        }
        args.push("--".into());
        args.extend(self.job_exec(&user, job));
        Cmd::new("systemd-run", args)
    }

    /// The sandbox of a program without a display, before its writable paths, with the limits of
    /// an `exec` unit: a job is foreground work in the background, not a server beside the desktop.
    fn job_sandbox(&self, user: &str, shared: bool) -> Vec<String> {
        let mut props = self.sandbox_props(user, shared);
        props.retain(|p| !REPLACED_PROPS.iter().any(|r| p.starts_with(r)));
        props.extend(self.display_access(user, Screen::None));
        props.extend([
            // The filter of an unattended `exec` (#860): a job has no display, so nothing needs
            // `ptrace` or cross-process memory access, and the job's own PID namespace is not
            // the only thing between it and the desktop's processes (same uid).
            FENCED_SYSCALL_FILTER.into(),
            FENCED_SYSCALL_ERRNO.into(),
            format!("CapabilityBoundingSet={WRAPPER_CAPABILITIES}"),
            format!("Environment=USER={user} LOGNAME={user}"),
        ]);
        // The desktop branch gives the `TasksMax` of an `exec` unit; no display comes with it.
        props.extend(self.program_limits(Screen::Desktop(0), &self.cfg.memory_max));
        props
    }

    /// `props` with the job's network and writable paths. Without the registries: no network at
    /// all and the home writable. With them: the proxy environment stays, `net_props` set the
    /// namespace and what is writable, and the log folder is writable for the log wrapper.
    fn job_network(
        &self,
        user: &str,
        job: &RunJob,
        shared: bool,
        mut props: Vec<String>,
        net_props: &[String],
    ) -> Vec<String> {
        let home = self.home(user);
        if job.registries {
            props.extend(net_props.iter().cloned());
            props.push(format!("ReadWritePaths=-{home}/{LOG_DIR}"));
            return props;
        }
        props.retain(|p| !NO_NETWORK_REMOVED_PROPS.iter().any(|r| p.starts_with(r)));
        props.push("PrivateNetwork=yes".into());
        let mut writable = home;
        if shared {
            writable.push(' ');
            writable.push_str(shared::SHARED_PATH);
        }
        props.push(format!("ReadWritePaths={writable}"));
        props
    }

    /// What the unit executes: as a program, into the namespace, then the init, the log wrapper
    /// and the command, with the job's folder as the wrapper's working folder.
    fn job_exec(&self, user: &str, job: &RunJob) -> Vec<String> {
        let segment = LOG_SEGMENT_BYTES.to_string();
        let home = self.home(user);
        let log_dir = format!("{home}/{LOG_DIR}");
        let log_file = self.log_file(user, &job.name);
        let folder = match &job.cwd_rel {
            Some(cwd_rel) => format!("{home}/{cwd_rel}"),
            None => home,
        };
        let mut argv = pid_namespace_prefix(user);
        let init = [INIT_INTERPRETER, "-e", NAMESPACE_INIT, "--"].map(String::from);
        let wrapped = [&job.command, &log_dir, &log_file, &segment, &folder].map(String::from);
        let job_argv = init.into_iter().chain(runner_argv(false)).chain(wrapped);
        // systemd expands `${VAR}` and `$$` in the argv it runs; `$$` passes one `$` through.
        argv.extend(job_argv.map(|a| a.replace('$', "$$")));
        argv
    }

    /// Starts `job` for the agent, as [`Self::start_program`] starts a program: unless its name
    /// is running or the agent is at the cap of programs, which jobs count toward.
    pub(super) async fn run_job(
        &self,
        id: &str,
        job: &RunJob,
    ) -> Result<InputOutput, DesktopError> {
        self.check_can_start()?;
        // Before anything is stopped: the log wrapper ends a job whose folder it cannot enter.
        let home = self.home(&user_name(id));
        if job
            .cwd_rel
            .as_deref()
            .is_some_and(|rel| !is_agent_dir(&home, rel))
        {
            return Err(bad_input("the folder is not a directory of the agent"));
        }
        let name = &job.name;
        let _guard = self.program_starts.lock().await;
        let loaded = self.loaded_programs(id).await?;
        for unit in units_to_clear(&loaded, name)? {
            self.stop_unit(&unit).await?;
        }
        self.launch_job(id, job).await?;
        Ok(json_output(&json!({
            "name": name,
            "running": true,
            "job": true,
            "minutes": job.minutes,
            "log": self.log_file(&user_name(id), name),
        })))
    }

    /// Caps the agent slice and starts the job's unit.
    async fn launch_job(&self, id: &str, job: &RunJob) -> Result<(), DesktopError> {
        let shared = self.shared_agents.lock().unwrap().contains(id);
        let unit = program_unit_name(id, &random_hex()?, &job.name);
        shared::run_ok(self.host.as_ref(), &self.agent_slice_limits(id)).await?;
        let net_props = self.job_net_props(id, job).await?;
        let cmd = self.job_unit(id, &unit, job, shared, &net_props);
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

    /// The registries properties of `job`'s unit; none for a job without the registries. The log
    /// folder is made first, as the agent: the unit's home is read-only, so the log wrapper could
    /// not make it, and root must never create a path inside the agent's home. The job is refused
    /// unless the folder is then the agent's own directory: the unit makes it writable, and a
    /// symlink there would make its target writable instead.
    async fn job_net_props(&self, id: &str, job: &RunJob) -> Result<Vec<String>, DesktopError> {
        if !job.registries {
            return Ok(Vec::new());
        }
        let Some(cwd_rel) = job.cwd_rel.as_deref() else {
            return Err(bad_input("malformed input arguments"));
        };
        let user = user_name(id);
        // Its exit status says nothing about what is there now; the check below does.
        self.host.run(&self.log_dir_as_agent(&user)).await?;
        if !is_agent_dir(&self.home(&user), LOG_DIR) {
            return Err(bad_input("the log folder is not a directory of the agent"));
        }
        self.registries_props(id, cwd_rel).await
    }

    /// Makes the agent's log folder with the agent's own uid.
    fn log_dir_as_agent(&self, user: &str) -> Cmd {
        let log_dir = format!("{}/{LOG_DIR}", self.home(user));
        let (set_uid, set_gid) = (format!("--reuid={user}"), format!("--regid={user}"));
        Cmd::new(
            "setpriv",
            [
                set_uid.as_str(),
                &set_gid,
                "--clear-groups",
                "--no-new-privs",
                "--",
                "mkdir",
                "-p",
                "-m",
                "700",
                "--",
                &log_dir,
            ],
        )
    }

    /// The names of the agent's loaded jobs, finished ones included: its program units whose
    /// description is `job <name>`.
    pub(super) async fn job_names(&self, id: &str) -> Result<HashSet<String>, DesktopError> {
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
        let names = out.stdout.lines().filter_map(|l| job_name_of(&prefix, l));
        Ok(names.map(str::to_string).collect())
    }

    /// `out`, the `{"programs": [...]}` of a `list_programs`, with `"job": true` on the entries
    /// that are jobs. On any error, and with no job listed, `out` comes back unchanged.
    pub(super) async fn mark_jobs(&self, id: &str, out: InputOutput) -> InputOutput {
        let Ok(mut listed) = serde_json::from_slice::<Value>(&out.result) else {
            return out;
        };
        let Some(programs) = listed.get_mut("programs").and_then(Value::as_array_mut) else {
            return out;
        };
        if programs.is_empty() {
            return out;
        }
        let Ok(jobs) = self.job_names(id).await else {
            return out;
        };
        let is_job = |p: &Value| p["name"].as_str().is_some_and(|name| jobs.contains(name));
        let mut marked = false;
        for program in programs.iter_mut().filter(|p| is_job(p)) {
            program["job"] = json!(true);
            marked = true;
        }
        if marked {
            json_output(&listed)
        } else {
            out
        }
    }
}

#[cfg(test)]
#[path = "jobs_tests.rs"]
mod tests;
