//! What a verify run is made of: the checked request, its places on disk and the `systemd-run`
//! units of its setup and checks. Every unit runs as [`VERIFY_USER`], never as the agent.

use std::collections::HashSet;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use guard_proto::vmdaemon::v1::{StartVerifyRequest, VerifyCheck, VerifyCommand};

use super::super::input::{bad_input, is_ulid, validate_agent};
use crate::error::DesktopError;
use crate::host::Cmd;

/// The system user every verify unit runs as; the image creates it.
pub const VERIFY_USER: &str = "magnet-verify";
/// The slice of every verify unit. A dash in a slice name means nesting, so it has none.
pub const VERIFY_SLICE: &str = "magnet_verify.slice";
/// Folder under the home root that holds the caches and trees of the verify runs.
const VERIFY_DIR: &str = ".magnet-verify";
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
/// The sandbox of every verify unit: the agent sandbox list, a private `/tmp` and no home at all
/// (the run's folders are bound per unit).
const SANDBOX: [&str; 9] = [
    "NoNewPrivileges=yes",
    "PrivateDevices=yes",
    "ProtectSystem=strict",
    "ProtectKernelTunables=yes",
    "ProtectControlGroups=yes",
    "RestrictSUIDSGID=yes",
    "UMask=0077",
    "PrivateTmp=yes",
    "ProtectHome=tmpfs",
];
/// Keeps git from the system configuration and from any user one.
const GIT_ENV: &str = "Environment=GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null";
/// Keeps npm from the audit and funding requests, which the registries path does not allow.
const NPM_QUIET_ENV: &str = "Environment=npm_config_audit=false npm_config_fund=false";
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
}

impl VerifySpec {
    /// Checks every value of `req`; the repository itself is checked when the run starts.
    pub(super) fn parse(req: StartVerifyRequest) -> Result<Self, DesktopError> {
        let agent = validate_agent(&req.agent_id)?;
        let run = validate_run(&req.run_id)?;
        let repo_rel = repo_rel(&req.repo_path).ok_or_else(|| bad_input("malformed repo_path"))?;
        if !is_commit(&req.commit_sha) {
            return Err(bad_input("malformed commit_sha"));
        }
        if !is_cache_key(&req.cache_key) {
            return Err(bad_input("malformed cache_key"));
        }
        let setup_ok = |s: &VerifyCommand| command_ok(&s.command, s.timeout_s);
        if !req.setup.as_ref().is_none_or(setup_ok) {
            return Err(bad_input("malformed setup"));
        }
        if !checks_ok(&req.checks) {
            return Err(bad_input("malformed checks"));
        }
        Ok(Self {
            agent,
            run,
            repo_rel,
            commit: req.commit_sha,
            setup: req.setup,
            checks: req.checks,
            cache_key: req.cache_key,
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

/// 1 to [`MAX_CHECKS`] well-formed checks with distinct ids.
fn checks_ok(checks: &[VerifyCheck]) -> bool {
    let mut seen = HashSet::new();
    let ok = |c: &VerifyCheck| is_check_id(&c.id) && command_ok(&c.command, c.timeout_s);
    (1..=MAX_CHECKS).contains(&checks.len())
        && checks.iter().all(|c| ok(c) && seen.insert(c.id.as_str()))
}

/// Where a run keeps its files, all under `<home root>/.magnet-verify/<agent>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Places {
    /// `<home root>/.magnet-verify`: root's, `0711`.
    pub base: String,
    /// The agent's folder in it: root's, `0711`.
    pub agent_dir: String,
    /// The dependency cache of the run's cache key; the checks only read it.
    pub deps: String,
    /// The build cache of the run's cache key.
    pub build: String,
    /// The run's own folder, deleted when the run ends.
    pub run: String,
}

impl Places {
    /// The places of the run `run` of `agent` (both lowercase) with the caches of `cache_key`.
    #[must_use]
    pub fn new(home_root: &str, agent: &str, cache_key: &str, run: &str) -> Self {
        let base = format!("{home_root}/{VERIFY_DIR}");
        let agent_dir = format!("{base}/{agent}");
        Self {
            deps: format!("{agent_dir}/{cache_key}/deps"),
            build: format!("{agent_dir}/{cache_key}/build"),
            run: format!("{agent_dir}/runs/{run}"),
            base,
            agent_dir,
        }
    }

    /// The bare repository the commit is fetched into.
    #[must_use]
    pub fn stage(&self) -> String {
        format!("{}/stage.git", self.run)
    }

    /// The clean tree of the commit, where setup and checks run.
    #[must_use]
    pub fn tree(&self) -> String {
        format!("{}/tree", self.run)
    }

    /// Points the tools' homes and caches into the two cache folders.
    fn cache_env(&self) -> String {
        let (deps, build) = (&self.deps, &self.build);
        format!(
            "Environment=HOME={build}/home TMPDIR=/tmp CARGO_HOME={deps}/cargo \
             npm_config_cache={deps}/npm PIP_CACHE_DIR={deps}/pip GOMODCACHE={deps}/gomod \
             CARGO_TARGET_DIR={build}/target GOCACHE={build}/gocache XDG_CACHE_HOME={build}/cache"
        )
    }
}

/// The unit (no `.service`) of the step `step` of the run `run`.
#[must_use]
pub fn unit_name(run: &str, step: &str) -> String {
    format!("magnet-verify-{run}-{step}")
}

/// The `systemd-run` invocation of one verify unit: `argv` as [`VERIFY_USER`] in
/// [`VERIFY_SLICE`] with [`SANDBOX`] and `props`, waited for with its output piped back.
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
    let fixed = SANDBOX.into_iter().chain([GIT_ENV]).map(String::from);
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

/// The unit of a run's setup: in the tree, with the network of `net` (see
/// [`setup_net_props`]) and both caches and the tree writable.
#[must_use]
pub fn setup_unit(run: &str, places: &Places, setup: &VerifyCommand, net: &[String]) -> Cmd {
    let tree = places.tree();
    let writable = format!("{} {} {tree}", places.deps, places.build);
    let mut props = net.to_vec();
    props.extend([
        format!("BindPaths={writable}"),
        format!("ReadWritePaths={writable}"),
        places.cache_env(),
    ]);
    command_unit(run, "setup", places, props, setup)
}

/// The unit of one check: in the tree, with no network, the dependency cache read-only and the
/// build cache and the tree writable.
#[must_use]
pub fn check_unit(run: &str, places: &Places, check: &VerifyCheck) -> Cmd {
    let tree = places.tree();
    let writable = format!("{} {tree}", places.build);
    let props = vec![
        "PrivateNetwork=yes".to_string(),
        format!("BindReadOnlyPaths={}", places.deps),
        format!("BindPaths={writable}"),
        format!("ReadWritePaths={writable}"),
        places.cache_env(),
    ];
    let (command, timeout_s) = (check.command.clone(), check.timeout_s);
    let command = VerifyCommand { command, timeout_s };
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
