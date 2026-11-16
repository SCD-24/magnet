//! The clean tree of a verify run's commit, and the worker that builds it and then runs the
//! setup and the checks on it. git never runs as root: every step is a unit of the verify user.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use guard_proto::vmdaemon::v1::{VerifyCheckResult, VerifyState};
use tokio::time::Instant;

use super::super::session::DesktopConfig;
use super::units::{
    check_unit, setup_unit, unit, unit_name, Places, VerifySpec, COMMAND_GRACE_S,
    OUTPUT_TAIL_MAX_BYTES, VERIFY_SLICE, VERIFY_USER,
};
use super::Shared;
use crate::error::DesktopError;
use crate::host::{Cmd, Host, Limited, Limits};
use crate::shared::run_ok;

/// Time limit of each of the three tree steps, in seconds.
pub const TREE_STEP_TIMEOUT_S: u64 = 120;
/// `error` of a run whose tree could not be built.
pub const TREE_FAILED: &str = "verify_tree_failed";
/// `error` of a run whose slice or folders could not be made.
pub const START_FAILED: &str = "verify_start_failed";
/// The one capability of the fetch step: the agent's files are made with umask 0077, so the
/// verify user reads them only with it.
const FETCH_CAPABILITY: &str = "CAP_DAC_READ_SEARCH";
/// What the fetch step must not read even with [`FETCH_CAPABILITY`].
const FETCH_HIDDEN: &str = "InaccessiblePaths=-/etc/magnet -/var/lib/magnet -/etc/shadow";
/// The serving side of the fetch. The configuration must be given here: `-c` on the outer git
/// does not reach this child, which would refuse the agent's repository as dubiously owned.
const UPLOAD_PACK: &str =
    "--upload-pack=git -c safe.directory=* -c uploadpack.allowAnySHA1InWant=true upload-pack";
/// Bytes of a unit's own stderr that are read; a command's output comes on stdout.
const STDERR_MAX_BYTES: usize = 4 * 1024;

/// What every tree step has: no network, and the run's folder as its only writable place.
fn tree_props(places: &Places) -> Vec<String> {
    vec![
        "PrivateNetwork=yes".to_string(),
        format!("BindPaths={}", places.run),
        format!("ReadWritePaths={}", places.run),
    ]
}

/// Step 1: an empty bare repository.
#[must_use]
pub fn init_unit(run: &str, places: &Places) -> Cmd {
    let argv = ["git", "init", "--bare", &places.stage()];
    unit(
        run,
        "init",
        TREE_STEP_TIMEOUT_S,
        None,
        tree_props(places),
        &argv,
    )
}

/// Step 2: fetches `commit` from the agent's repository `repo` (absolute, checked by the
/// caller), bound read-only. The only step with a capability.
#[must_use]
pub fn fetch_unit(run: &str, places: &Places, repo: &str, commit: &str) -> Cmd {
    let mut props = tree_props(places);
    props.extend([
        format!("BindReadOnlyPaths={repo}"),
        format!("AmbientCapabilities={FETCH_CAPABILITY}"),
        format!("CapabilityBoundingSet={FETCH_CAPABILITY}"),
        FETCH_HIDDEN.to_string(),
    ]);
    let (stage, url) = (places.stage(), format!("file://{repo}"));
    let argv = [
        "git",
        "-C",
        &stage,
        "-c",
        "safe.directory=*",
        "-c",
        "core.hooksPath=/dev/null",
        "fetch",
        "--no-tags",
        "--depth=1",
        UPLOAD_PACK,
        &url,
        commit,
    ];
    unit(run, "fetch", TREE_STEP_TIMEOUT_S, None, props, &argv)
}

/// Step 3: checks `commit` out of the bare repository into the tree.
#[must_use]
pub fn checkout_unit(run: &str, places: &Places, commit: &str) -> Cmd {
    let git_dir = format!("--git-dir={}", places.stage());
    let work_tree = format!("--work-tree={}", places.tree());
    let argv = [
        "git", &git_dir, &work_tree, "checkout", "-f", commit, "--", ".",
    ];
    let props = tree_props(places);
    unit(run, "checkout", TREE_STEP_TIMEOUT_S, None, props, &argv)
}

/// Caps the slice of the verify units; it does not outlive a boot, so it runs before each run.
#[must_use]
pub fn slice_limits(cfg: &DesktopConfig) -> Cmd {
    let args = [
        "set-property".to_string(),
        "--runtime".into(),
        VERIFY_SLICE.into(),
        format!("MemoryMax={}", cfg.memory_max),
        "MemorySwapMax=0".into(),
        format!("TasksMax={}", cfg.tasks_max),
        format!("CPUQuota={}", cfg.cpu_quota),
    ];
    Cmd::new("systemctl", args)
}

/// Makes the run's folders: root's two (`0711`), then the verify user's four (`0700`). None of
/// them is in a place an agent can write.
#[must_use]
pub fn make_dirs(places: &Places) -> [Cmd; 2] {
    let install = |mode: &str, owner: &str, dirs: &[&str]| {
        let head = ["-d", "-m", mode, "-o", owner, "-g", owner, "--"];
        Cmd::new("install", head.iter().chain(dirs).copied())
    };
    let (stage, tree) = (places.stage(), places.tree());
    [
        install("0711", "root", &[&places.base, &places.agent_dir]),
        install(
            "0700",
            VERIFY_USER,
            &[&places.deps, &places.build, &stage, &tree],
        ),
    ]
}

/// Deletes a run's folder `run_dir`, a path the daemon built; the caches stay.
#[must_use]
pub fn remove_run(run_dir: &str) -> Cmd {
    Cmd::new("rm", ["-rf", "--one-file-system", "--", run_dir])
}

/// One accepted run and what its units need.
#[derive(Debug)]
pub(super) struct Job {
    /// The checked request.
    pub(super) spec: VerifySpec,
    /// The agent's repository, absolute: exactly the path that was checked.
    pub(super) repo: String,
    /// Where the run keeps its files.
    pub(super) places: Places,
    /// The network properties of the setup unit; empty without a setup.
    pub(super) setup_net: Vec<String>,
}

impl Job {
    /// The run `spec` on the checked repository `repo`, with its places under `home_root`.
    pub(super) fn new(home_root: &str, spec: VerifySpec, repo: String, net: Vec<String>) -> Self {
        let places = Places::new(home_root, &spec.agent, &spec.cache_key, &spec.run);
        let setup_net = net;
        Self {
            spec,
            repo,
            places,
            setup_net,
        }
    }
}

/// Runs the accepted runs one at a time, on a background task.
pub(super) struct Worker {
    /// Runs the units.
    host: Arc<dyn Host>,
    /// The limits of the verify slice.
    cfg: DesktopConfig,
    /// The runs and their queue.
    shared: Arc<Shared>,
    /// Where the status folders live.
    root: PathBuf,
}

/// Whether a command ran, exited 0 and was not killed at its time limit.
fn passed(result: &VerifyCheckResult) -> bool {
    result.ran && result.exit_code == 0 && !result.timed_out
}

impl Worker {
    /// A worker that runs units through `host` and keeps the statuses under `root`.
    pub(super) fn new(
        host: Arc<dyn Host>,
        cfg: DesktopConfig,
        shared: Arc<Shared>,
        root: PathBuf,
    ) -> Self {
        Self {
            host,
            cfg,
            shared,
            root,
        }
    }

    /// Runs `first`, then every run that waits, in order. Each run ends `DONE` and its folder
    /// is deleted, whatever happened.
    pub(super) async fn work(self, first: Job) {
        let mut next = Some(first);
        while let Some(job) = next {
            let error = self.steps(&job).await.err().unwrap_or_default();
            self.shared.update(&self.root, &job.spec.run, |status| {
                status.set_state(VerifyState::Done);
                status.error = error.to_string();
            });
            self.run_logged(&remove_run(&job.places.run)).await;
            next = self.shared.advance(&self.root);
        }
    }

    /// Whether the run is neither stopped nor finished.
    fn live(&self, job: &Job) -> bool {
        self.shared.live(&job.spec.run)
    }

    /// Builds the tree, then runs the setup and the checks. The error is the run's `error`.
    async fn steps(&self, job: &Job) -> Result<(), &'static str> {
        let (run, places, commit) = (&job.spec.run, &job.places, &job.spec.commit);
        if !self.live(job) {
            return Ok(());
        }
        if let Err(e) = self.prepare(places).await {
            tracing::warn!(run, error = %e, "cannot prepare the verify run");
            return Err(START_FAILED);
        }
        let tree = [
            ("init", init_unit(run, places)),
            ("fetch", fetch_unit(run, places, &job.repo, commit)),
            ("checkout", checkout_unit(run, places, commit)),
        ];
        for (step, cmd) in &tree {
            if !self.live(job) {
                return Ok(());
            }
            let result = self.timed(cmd, run, step, (TREE_STEP_TIMEOUT_S, 0)).await;
            if !passed(&result) {
                let (exit_code, timed_out) = (result.exit_code, result.timed_out);
                tracing::warn!(run, step, exit_code, timed_out, "verify tree step failed");
                return Err(TREE_FAILED);
            }
        }
        self.commands(job).await;
        Ok(())
    }

    /// Caps the slice and makes the run's folders.
    async fn prepare(&self, places: &Places) -> Result<(), DesktopError> {
        run_ok(self.host.as_ref(), &slice_limits(&self.cfg)).await?;
        for cmd in make_dirs(places) {
            run_ok(self.host.as_ref(), &cmd).await?;
        }
        Ok(())
    }

    /// Runs the setup, then every check in order whatever the earlier ones did; no check runs
    /// after a setup that failed, and nothing more once the run was stopped.
    async fn commands(&self, job: &Job) {
        let (spec, places) = (&job.spec, &job.places);
        let run = spec.run.as_str();
        if let Some(setup) = spec.setup.as_ref().filter(|_| self.live(job)) {
            let cmd = setup_unit(run, places, setup, &job.setup_net);
            let limit = (setup.timeout_s.into(), COMMAND_GRACE_S);
            let result = self.timed(&cmd, run, "setup", limit).await;
            let ok = passed(&result);
            let set = |status: &mut super::Status| status.setup = Some(result);
            if !self.shared.update(&self.root, run, set) || !ok {
                return;
            }
        }
        for (i, check) in spec.checks.iter().enumerate() {
            if !self.live(job) {
                return;
            }
            let step = format!("check-{}", check.id);
            let cmd = check_unit(run, places, check);
            let limit = (check.timeout_s.into(), COMMAND_GRACE_S);
            let mut result = self.timed(&cmd, run, &step, limit).await;
            result.id.clone_from(&check.id);
            let set = |status: &mut super::Status| status.results[i] = result;
            self.shared.update(&self.root, run, set);
        }
    }

    /// Runs the unit of `step` and reports how it ended. `limit` is the step's time limit and
    /// how much longer the daemon waits, both in seconds. The step timed out when the daemon had
    /// to kill it or when it took the limit or longer by the daemon's own clock, which nothing
    /// in the unit can change. `ran` is false when the unit could not be started, or the run was
    /// stopped under it.
    async fn timed(
        &self,
        cmd: &Cmd,
        run: &str,
        step: &str,
        limit: (u64, u64),
    ) -> VerifyCheckResult {
        let (timeout, grace) = (Duration::from_secs(limit.0), Duration::from_secs(limit.1));
        let id = step.to_string();
        let started = Instant::now();
        let Some(out) = self.run_unit(cmd, run, step, timeout + grace).await else {
            return VerifyCheckResult {
                id,
                ..Default::default()
            };
        };
        let elapsed = started.elapsed();
        VerifyCheckResult {
            id,
            exit_code: out.status.unwrap_or(-1),
            duration_ms: i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX),
            output_tail: String::from_utf8_lossy(&out.stdout).into_owned(),
            timed_out: out.timed_out || elapsed >= timeout,
            ran: true,
        }
    }

    /// Runs the unit of `step` until it ends, `deadline` passes or the run is stopped. A unit
    /// that did not end by itself is stopped by its exact name, so a stop cannot miss a unit
    /// that was just being started. `None` when the unit could not be started or the run was
    /// stopped.
    async fn run_unit(
        &self,
        cmd: &Cmd,
        run: &str,
        step: &str,
        deadline: Duration,
    ) -> Option<Limited> {
        let limits = Limits {
            timeout: deadline,
            max_stdout: OUTPUT_TAIL_MAX_BYTES,
            max_stderr: STDERR_MAX_BYTES,
        };
        let out = tokio::select! {
            out = self.host.run_limited(cmd, &limits) => Some(out),
            () = self.shared.stopped(run) => None,
        };
        if !matches!(&out, Some(Ok(out)) if !out.timed_out) {
            let unit = format!("{}.service", unit_name(run, step));
            self.run_logged(&Cmd::new("systemctl", ["stop", &unit]))
                .await;
        }
        let failed = |e| tracing::warn!(run, step, error = %e, "cannot start a verify unit");
        out?.map_err(failed).ok()
    }

    /// Runs `cmd`; a failure is logged, not returned.
    async fn run_logged(&self, cmd: &Cmd) {
        if let Err(e) = run_ok(self.host.as_ref(), cmd).await {
            tracing::warn!(error = %e, "verify cleanup command failed");
        }
    }
}
