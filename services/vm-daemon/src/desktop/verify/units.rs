//! What a verify run is made of: the checked request, its places on disk and the `systemd-run`
//! units of its setup and checks. Every unit runs as [`VERIFY_USER`], never as the agent.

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

/// The system user every verify unit runs as; the image creates it.
pub const VERIFY_USER: &str = "magnet-verify";
/// The slice of every verify unit. A dash in a slice name means nesting, so it has none.
pub const VERIFY_SLICE: &str = "magnet_verify.slice";
/// Seconds a unit's `RuntimeMaxSec` allows beyond the daemon's own timeout: a backstop in case
/// the daemon dies before it stops the unit.
const UNIT_GRACE_S: u64 = 5;
/// Seconds the daemon waits beyond a command's time limit before it kills the unit itself.
/// [`TAIL_WRAPPER`] ends the command at the limit, and 5 seconds later anything of it that
/// ignored that, so the end of the output is printed before the daemon's own deadline.
pub const COMMAND_GRACE_S: u64 = 10;
/// Bytes of a command's output that are kept; [`TAIL_WRAPPER`] cuts there.
pub const OUTPUT_TAIL_MAX_BYTES: usize = 64 * 1024;
/// Most checks of one run.
const MAX_CHECKS: usize = 16;
/// Longest command, in characters.
const MAX_COMMAND_CHARS: usize = 4096;
/// Longest time limit of a command, in seconds.
const MAX_TIMEOUT_S: u32 = 7200;
/// Longest `report_path`, in bytes.
const MAX_REPORT_PATH_BYTES: usize = 300;
/// The step of the setup unit: the one verify unit that may open IP sockets. No other step can
/// be named so, as a check's steps carry a prefix.
pub(crate) const SETUP_STEP: &str = "setup";
/// Runs the command `$1` for at most `$2` seconds and prints only the end of its combined
/// output: the last 200 lines, at most [`OUTPUT_TAIL_MAX_BYTES`] bytes. `timeout` ends the
/// command's process group at the limit, so the output ends and its tail is printed while the
/// unit still runs. The command's exit status comes back through fd 3; fd 4 is the unit's own
/// stdout. Whether the limit was hit is not read from here: the daemon measures the time.
pub const TAIL_WRAPPER: &str = r#"exec 4>&1
rc=$({ { timeout -k 5 "$2" /bin/sh -c "$1" 2>&1 3>&- 4>&-; echo "$?" >&3; } | {
  exec 3>&-
  tail -n 200 | tail -c 65536 >&4
}; } 3>&1)
[ -n "$rc" ] && exit "$rc"
exit 1
"#;

/// A verify run whose every value was checked.
#[derive(Debug, Clone)]
pub(crate) struct VerifySpec {
    /// The agent, lowercase.
    pub(super) agent: String,
    /// The run, lowercase.
    pub(super) run: String,
    /// The repository, as the path after `~/`.
    pub(super) repo_rel: String,
    /// The commit to check, as lowercase hex.
    pub(super) commit: String,
    /// What runs before the checks, with registry access.
    pub(super) setup: Option<VerifyCommand>,
    /// The checks, in request order.
    pub(super) checks: Vec<VerifyCheck>,
    /// Names the caches the run uses.
    pub(super) cache_key: String,
    /// Whether the run came through `StartCheckedVerify`: the scripts are resolved and bound to
    /// their expected hashes, the tree is restored before each check and reports are read.
    pub(super) checked: bool,
    /// Builds the tree and resolves the scripts, and runs nothing; such a run has no setup.
    pub(super) resolve_only: bool,
}

impl VerifySpec {
    /// Checks every value of `req`; the repository itself is checked when the run starts. Only
    /// a `checked` request may set an expected hash, a report path or `resolve_only`.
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

    /// Whether the run has a setup, which needs the registries namespace.
    pub(crate) fn has_setup(&self) -> bool {
        self.setup.is_some()
    }
}

/// The lowercase form of a run id, which must be a ULID.
pub(super) fn validate_run(run_id: &str) -> Result<String, DesktopError> {
    if is_ulid(run_id) {
        Ok(run_id.to_ascii_lowercase())
    } else {
        Err(bad_input("run_id must be a ULID"))
    }
}

/// The path after `~/` of a repository path that can stand in a systemd property and in a
/// `file://` URL: no `..` segment, whitespace, control character, `:`, `,` or backslash, and no
/// `%`, which git would decode after the path was checked.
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

/// 40 (SHA-1) or 64 (SHA-256) lowercase hex digits.
fn is_commit(sha: &str) -> bool {
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    matches!(sha.len(), 40 | 64) && sha.bytes().all(hex)
}

/// `[a-z0-9]{1,64}`.
fn is_cache_key(key: &str) -> bool {
    (1..=64).contains(&key.len()) && key.bytes().all(is_lower_alnum)
}

/// `[a-z0-9][a-z0-9_-]{0,31}`: it is part of a unit name.
fn is_check_id(id: &str) -> bool {
    let rest = |b: u8| is_lower_alnum(b) || matches!(b, b'_' | b'-');
    (1..=32).contains(&id.len())
        && id.bytes().next().is_some_and(is_lower_alnum)
        && id.bytes().all(rest)
}

/// A command of 1 to [`MAX_COMMAND_CHARS`] characters without NUL, limited to 1 to
/// [`MAX_TIMEOUT_S`] seconds.
fn command_ok(command: &str, timeout_s: u32) -> bool {
    (1..=MAX_COMMAND_CHARS).contains(&command.chars().count())
        && !command.contains('\0')
        && (1..=MAX_TIMEOUT_S).contains(&timeout_s)
}

/// Empty, or 64 lowercase hex digits.
fn is_hash_or_empty(hash: &str) -> bool {
    hash.is_empty() || (hash.len() == 64 && is_commit(hash))
}

/// Empty, or a path relative to the tree of at most [`MAX_REPORT_PATH_BYTES`] bytes with no
/// `..` segment, no leading `/`, and no NUL, backslash or other control character.
fn is_report_path(path: &str) -> bool {
    let unfit = |c: char| c.is_control() || c == '\\';
    path.is_empty()
        || (path.len() <= MAX_REPORT_PATH_BYTES
            && !path.starts_with('/')
            && !path.chars().any(unfit)
            && !path.split('/').any(|s| s == ".."))
}

/// A well-formed check: its id, command, limit, expected hash and report path.
fn check_ok(c: &VerifyCheck) -> bool {
    is_check_id(&c.id)
        && command_ok(&c.command, c.timeout_s)
        && is_hash_or_empty(&c.expected_script_sha256)
        && is_report_path(&c.report_path)
}

/// 1 to [`MAX_CHECKS`] well-formed checks with distinct ids.
fn checks_ok(checks: &[VerifyCheck]) -> bool {
    let mut seen = HashSet::new();
    (1..=MAX_CHECKS).contains(&checks.len())
        && checks
            .iter()
            .all(|c| check_ok(c) && seen.insert(c.id.as_str()))
}

/// Whether `req` sets a field only `StartCheckedVerify` honours.
fn sets_checked_fields(req: &StartVerifyRequest) -> bool {
    let setup = req.setup.as_ref();
    let check = |c: &VerifyCheck| !c.expected_script_sha256.is_empty() || !c.report_path.is_empty();
    req.resolve_only
        || setup.is_some_and(|s| !s.expected_script_sha256.is_empty())
        || req.checks.iter().any(check)
}

/// Checks the setup and the checks of `req`; a request that is not `checked` must leave the
/// fields of `StartCheckedVerify` unset.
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

/// The unit (no `.service`) of the step `step` of the run `run`.
#[must_use]
pub fn unit_name(run: &str, step: &str) -> String {
    format!("magnet-verify-{run}-{step}")
}

/// The `systemd-run` invocation of one verify unit: `argv` as [`VERIFY_USER`] in
/// [`VERIFY_SLICE`] with [`SANDBOX`], the address families of its step (IP only for
/// [`SETUP_STEP`]), the [`HIDDEN`] paths and `props`, waited for with its output piped back.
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
    // systemd expands `${VAR}` and `$$` in the argv it runs; `$$` passes one `$` through.
    line.extend(argv.iter().map(|a| a.replace('$', "$$")));
    Cmd::new("systemd-run", line)
}

/// What a setup unit adds for its network: the agent's registries namespace `netns`, the proxy
/// rules and environment (`network`) and the CA environment (`ca`).
#[must_use]
pub fn setup_net_props(netns: &str, network: Vec<String>, ca: Vec<String>) -> Vec<String> {
    let mut props = vec![format!("NetworkNamespacePath={netns}")];
    props.extend(network);
    props.extend(ca);
    props.push(NPM_QUIET_ENV.to_string());
    props
}

/// The `systemd-run` invocation of a command limited to `timeout_s` seconds: `command` under
/// [`TAIL_WRAPPER`], as a positional argument, in the tree.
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

/// Binds `writable` and `read_only` (when any) into a unit, with the tools' environment.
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

/// The unit of a run's setup: in the tree, with the network of `net` (see
/// [`setup_net_props`]), and the commit's caches, the shared stores, the run's home and temp
/// folder and the tree writable.
#[must_use]
pub fn setup_unit(run: &str, places: &Places, setup: &VerifyCommand, net: &[String]) -> Cmd {
    let mut writable = vec![places.deps.clone(), places.build.clone()];
    writable.extend(places.stores());
    writable.extend([places.home(), places.tmp(), places.tree()]);
    let mut props = net.to_vec();
    props.extend(cache_props(places, &writable, &[]));
    command_unit(run, SETUP_STEP, places, props, setup)
}

/// The unit of one check: in the tree, with no network, the dependency cache and the shared
/// stores read-only, and the build cache, the run's home and temp folder and the tree writable.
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

/// The run folders a daemon that died left under `home_root`: every entry of every agent's
/// `runs` folder. An agent folder or a `runs` folder that is not a real directory of `owner`
/// (root) is skipped, so nothing is listed through a symlink or in a place another user made.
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
