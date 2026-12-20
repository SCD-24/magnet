use std::collections::HashSet;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use guard_proto::vmdaemon::v1::{StartVerifyRequest, VerifyCheck, VerifyCommand};

use super::super::input::{bad_input, is_ulid, validate_agent};
use super::caches::{Places, VERIFY_DIR};
use super::sandbox::{families, GIT_ENV, HIDDEN, NPM_QUIET_ENV, SANDBOX};
use crate::error::DesktopError;
use crate::host::Cmd;

pub const VERIFY_USER: &str = "magnet-verify";
pub const VERIFY_SLICE: &str = "magnet_verify.slice";
const UNIT_GRACE_S: u64 = 5;
pub const COMMAND_GRACE_S: u64 = 10;
pub const OUTPUT_TAIL_MAX_BYTES: usize = 64 * 1024;
const MAX_CHECKS: usize = 16;
const MAX_COMMAND_CHARS: usize = 4096;
const MAX_TIMEOUT_S: u32 = 7200;
const MAX_REPORT_PATH_BYTES: usize = 300;
pub(crate) const SETUP_STEP: &str = "setup";
pub const TAIL_WRAPPER: &str = r#"exec 4>&1
rc=$({ { timeout -k 5 "$2" /bin/sh -c "$1" 2>&1 3>&- 4>&-; echo "$?" >&3; } | {
  exec 3>&-
  tail -n 200 | tail -c 65536 >&4
}; } 3>&1)
[ -n "$rc" ] && exit "$rc"
exit 1
"#;

#[derive(Debug, Clone)]
pub(crate) struct VerifySpec {
    pub(super) agent: String,
    pub(super) run: String,
    pub(super) repo_rel: String,
    pub(super) commit: String,
    pub(super) setup: Option<VerifyCommand>,
    pub(super) checks: Vec<VerifyCheck>,
    pub(super) cache_key: String,
    pub(super) checked: bool,
    pub(super) resolve_only: bool,
}

impl VerifySpec {
    pub(super) fn parse(req: StartVerifyRequest, checked: bool) -> Result<Self, DesktopError> {
        let agent = validate_agent(&req.agent_id)?;
        let run = validate_run(&req.run_id)?;
        let repo_rel = repo_rel(&req.repo_path).ok_or_else(|| bad_input("malformed repo_path"))?;
        if !is_commit(&req.commit_sha) {
            return Err(bad_input("malformed commit_sha"));
        }
        if !is_cache_key(&req.cache_key) {
            return Err(bad_input("malformed cache_key"));
        }
        validate_commands(&req, checked)?;
        let setup = req.setup.filter(|_| !req.resolve_only);
        Ok(Self {
            agent,
            run,
            repo_rel,
            commit: req.commit_sha,
            setup,
            checks: req.checks,
            cache_key: req.cache_key,
            checked,
            resolve_only: req.resolve_only,
        })
    }

    pub(crate) fn has_setup(&self) -> bool {
        self.setup.is_some()
    }
}

pub(super) fn validate_run(run_id: &str) -> Result<String, DesktopError> {
    if is_ulid(run_id) {
        Ok(run_id.to_ascii_lowercase())
    } else {
        Err(bad_input("run_id must be a ULID"))
    }
}

fn repo_rel(path: &str) -> Option<String> {
    let rel = path.strip_prefix("~/")?;
    let unfit =
        |c: char| c.is_whitespace() || c.is_control() || matches!(c, ':' | ',' | '\\' | '%');
    let fits = !rel.is_empty() && !rel.chars().any(unfit) && !rel.split('/').any(|s| s == "..");
    fits.then(|| rel.to_string())
}

fn is_lower_alnum(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit()
}

fn is_commit(sha: &str) -> bool {
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    matches!(sha.len(), 40 | 64) && sha.bytes().all(hex)
}

fn is_cache_key(key: &str) -> bool {
    (1..=64).contains(&key.len()) && key.bytes().all(is_lower_alnum)
}

fn is_check_id(id: &str) -> bool {
    let rest = |b: u8| is_lower_alnum(b) || matches!(b, b'_' | b'-');
    (1..=32).contains(&id.len())
        && id.bytes().next().is_some_and(is_lower_alnum)
        && id.bytes().all(rest)
}

fn command_ok(command: &str, timeout_s: u32) -> bool {
    (1..=MAX_COMMAND_CHARS).contains(&command.chars().count())
        && !command.contains('\0')
        && (1..=MAX_TIMEOUT_S).contains(&timeout_s)
}

fn is_hash_or_empty(hash: &str) -> bool {
    hash.is_empty() || (hash.len() == 64 && is_commit(hash))
}

fn is_report_path(path: &str) -> bool {
    let unfit = |c: char| c.is_control() || c == '\\';
    path.is_empty()
        || (path.len() <= MAX_REPORT_PATH_BYTES
            && !path.starts_with('/')
            && !path.chars().any(unfit)
            && !path.split('/').any(|s| s == ".."))
}

fn check_ok(c: &VerifyCheck) -> bool {
    is_check_id(&c.id)
        && command_ok(&c.command, c.timeout_s)
        && is_hash_or_empty(&c.expected_script_sha256)
        && is_report_path(&c.report_path)
}

fn checks_ok(checks: &[VerifyCheck]) -> bool {
    let mut seen = HashSet::new();
    (1..=MAX_CHECKS).contains(&checks.len())
        && checks
            .iter()
            .all(|c| check_ok(c) && seen.insert(c.id.as_str()))
}

fn sets_checked_fields(req: &StartVerifyRequest) -> bool {
    let setup = req.setup.as_ref();
    let check = |c: &VerifyCheck| !c.expected_script_sha256.is_empty() || !c.report_path.is_empty();
    req.resolve_only
        || setup.is_some_and(|s| !s.expected_script_sha256.is_empty())
        || req.checks.iter().any(check)
}

fn validate_commands(req: &StartVerifyRequest, checked: bool) -> Result<(), DesktopError> {
    if !checked && sets_checked_fields(req) {
        return Err(bad_input(
            "expected_script_sha256, report_path and resolve_only need StartCheckedVerify",
        ));
    }
    let setup_ok = |s: &VerifyCommand| {
        command_ok(&s.command, s.timeout_s) && is_hash_or_empty(&s.expected_script_sha256)
    };
    if !req.setup.as_ref().is_none_or(setup_ok) {
        return Err(bad_input("malformed setup"));
    }
    if !checks_ok(&req.checks) {
        return Err(bad_input("malformed checks"));
    }
    Ok(())
}

#[must_use]
pub fn unit_name(run: &str, step: &str) -> String {
    format!("magnet-verify-{run}-{step}")
}

#[must_use]
pub fn unit(
    run: &str,
    step: &str,
    timeout_s: u64,
    cwd: Option<&str>,
    props: Vec<String>,
    argv: &[&str],
) -> Cmd {
    let mut line = vec![
        format!("--unit={}", unit_name(run, step)),
        format!("--slice={VERIFY_SLICE}"),
        format!("--uid={VERIFY_USER}"),
        format!("--gid={VERIFY_USER}"),
    ];
    line.extend(["--collect", "--quiet", "--wait", "--pipe"].map(String::from));
    line.extend(cwd.map(|dir| format!("--working-directory={dir}")));
    let own = [families(step == SETUP_STEP), HIDDEN, GIT_ENV];
    let fixed = SANDBOX.into_iter().chain(own).map(String::from);
    let runtime = format!("RuntimeMaxSec={}", timeout_s + UNIT_GRACE_S);
    for prop in fixed.chain([runtime]).chain(props) {
        line.extend(["--property".to_string(), prop]);
    }
    line.push("--".into());
    line.extend(argv.iter().map(|a| a.replace('$', "$$")));
    Cmd::new("systemd-run", line)
}

#[must_use]
pub fn setup_net_props(netns: &str, network: Vec<String>, ca: Vec<String>) -> Vec<String> {
    let mut props = vec![format!("NetworkNamespacePath={netns}")];
    props.extend(network);
    props.extend(ca);
    props.push(NPM_QUIET_ENV.to_string());
    props
}

fn command_unit(
    run: &str,
    step: &str,
    places: &Places,
    props: Vec<String>,
    command: &VerifyCommand,
) -> Cmd {
    let limit = command.timeout_s.to_string();
    let argv = [
        "/bin/sh",
        "-c",
        TAIL_WRAPPER,
        "verify",
        &command.command,
        &limit,
    ];
    let runtime_s = u64::from(command.timeout_s) + COMMAND_GRACE_S;
    unit(run, step, runtime_s, Some(&places.tree()), props, &argv)
}

fn cache_props(places: &Places, writable: &[String], read_only: &[String]) -> Vec<String> {
    let writable = writable.join(" ");
    let read_only =
        (!read_only.is_empty()).then(|| format!("BindReadOnlyPaths={}", read_only.join(" ")));
    let mut props: Vec<String> = read_only.into_iter().collect();
    props.extend([
        format!("BindPaths={writable}"),
        format!("ReadWritePaths={writable}"),
        places.cache_env(),
    ]);
    props
}

#[must_use]
pub fn setup_unit(run: &str, places: &Places, setup: &VerifyCommand, net: &[String]) -> Cmd {
    let mut writable = vec![places.deps.clone(), places.build.clone()];
    writable.extend(places.stores());
    writable.extend([places.home(), places.tmp(), places.tree()]);
    let mut props = net.to_vec();
    props.extend(cache_props(places, &writable, &[]));
    command_unit(run, SETUP_STEP, places, props, setup)
}

#[must_use]
pub fn check_unit(run: &str, places: &Places, check: &VerifyCheck) -> Cmd {
    let mut read_only = vec![places.deps.clone()];
    read_only.extend(places.stores());
    let writable = [
        places.build.clone(),
        places.home(),
        places.tmp(),
        places.tree(),
    ];
    let mut props = vec!["PrivateNetwork=yes".to_string()];
    props.extend(cache_props(places, &writable, &read_only));
    let (command, timeout_s) = (check.command.clone(), check.timeout_s);
    let command = VerifyCommand {
        command,
        timeout_s,
        expected_script_sha256: String::new(),
    };
    command_unit(run, &format!("check-{}", check.id), places, props, &command)
}

#[must_use]
pub fn leftover_runs(home_root: &str, owner: u32) -> Vec<String> {
    let own_dir = |path: &Path| {
        let meta = fs::symlink_metadata(path).ok()?;
        (meta.is_dir() && meta.uid() == owner).then_some(())
    };
    let entries = |dir: &Path| {
        let listed = own_dir(dir).and_then(|()| fs::read_dir(dir).ok());
        let paths = listed.into_iter().flatten().flatten().map(|e| e.path());
        paths.collect::<Vec<_>>()
    };
    let agents = entries(&Path::new(home_root).join(VERIFY_DIR));
    let agents = agents.iter().filter(|agent| own_dir(agent).is_some());
    let runs = agents.flat_map(|agent| entries(&agent.join("runs")));
    let mut runs: Vec<String> = runs
        .filter_map(|run| run.to_str().map(String::from))
        .collect();
    runs.sort_unstable();
    runs
}
