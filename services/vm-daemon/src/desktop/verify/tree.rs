use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use guard_proto::vmdaemon::v1::{VerifyCheck, VerifyCheckResult, VerifyCommand, VerifyState};
use tokio::time::Instant;

use super::super::session::DesktopConfig;
use super::caches::{stale_commits, Places};
use super::script::Resolved;
use super::stage::{checkout_unit, fetch_unit, init_unit, TREE_STEP_TIMEOUT_S};
use super::units::{
    check_unit, setup_unit, unit_name, VerifySpec, COMMAND_GRACE_S, OUTPUT_TAIL_MAX_BYTES,
    SETUP_STEP, VERIFY_SLICE, VERIFY_USER,
};
use super::{Shared, Status};
use crate::error::DesktopError;
use crate::host::{Cmd, Host, Limited, Limits};
use crate::shared::run_ok;

pub const TREE_FAILED: &str = "verify_tree_failed";
pub const START_FAILED: &str = "verify_start_failed";
const STDERR_MAX_BYTES: usize = 4 * 1024;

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

#[must_use]
pub fn make_dirs(places: &Places) -> [Cmd; 2] {
    let install = |mode: &str, owner: &str, dirs: Vec<String>| {
        let head = ["-d", "-m", mode, "-o", owner, "-g", owner, "--"].map(String::from);
        Cmd::new("install", head.into_iter().chain(dirs))
    };
    let p = places;
    let root = [&p.base, &p.agent_dir, &p.key_dir, &p.commit_dir, &p.store];
    let mut own = vec![p.deps.clone(), p.build.clone()];
    own.extend(p.stores());
    own.extend([p.stage(), p.tree(), p.home(), p.tmp()]);
    [
        install("0711", "root", root.map(String::clone).to_vec()),
        install("0700", VERIFY_USER, own),
    ]
}

#[must_use]
pub fn remove_run(run_dir: &str) -> Cmd {
    Cmd::new("rm", ["-rf", "--one-file-system", "--", run_dir])
}

#[derive(Debug)]
pub(super) struct Job {
    pub(super) spec: VerifySpec,
    pub(super) repo: String,
    pub(super) places: Places,
    pub(super) setup_net: Vec<String>,
}

impl Job {
    pub(super) fn new(home_root: &str, spec: VerifySpec, repo: String, net: Vec<String>) -> Self {
        let (agent, key) = (&spec.agent, &spec.cache_key);
        let places = Places::new(home_root, agent, key, &spec.commit, &spec.run);
        let setup_net = net;
        Self {
            spec,
            repo,
            places,
            setup_net,
        }
    }
}

pub(super) struct Worker {
    host: Arc<dyn Host>,
    cfg: DesktopConfig,
    pub(super) shared: Arc<Shared>,
    pub(super) root: PathBuf,
    owner: u32,
}

pub(super) fn passed(result: &VerifyCheckResult) -> bool {
    result.ran && result.exit_code == 0 && !result.timed_out
}

impl Worker {
    pub(super) fn new(
        host: Arc<dyn Host>,
        cfg: DesktopConfig,
        shared: Arc<Shared>,
        root: PathBuf,
        owner: u32,
    ) -> Self {
        Self {
            host,
            cfg,
            shared,
            root,
            owner,
        }
    }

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

    pub(super) fn live(&self, job: &Job) -> bool {
        self.shared.live(&job.spec.run)
    }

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
        self.commands(job).await
    }

    async fn prepare(&self, places: &Places) -> Result<(), DesktopError> {
        run_ok(self.host.as_ref(), &slice_limits(&self.cfg)).await?;
        for cmd in make_dirs(places) {
            run_ok(self.host.as_ref(), &cmd).await?;
        }
        for stale in stale_commits(places, self.owner) {
            self.run_logged(&remove_run(&stale)).await;
        }
        Ok(())
    }

    async fn commands(&self, job: &Job) -> Result<(), &'static str> {
        if job.spec.checked {
            return self.checked_commands(job).await;
        }
        if let Some(setup) = job.spec.setup.as_ref().filter(|_| self.live(job)) {
            if !self.run_setup(job, setup, None).await {
                return Ok(());
            }
        }
        for (i, check) in job.spec.checks.iter().enumerate() {
            if !self.live(job) {
                return Ok(());
            }
            let result = self.run_check(job, check).await;
            let set = |status: &mut Status| status.results[i] = result;
            self.shared.update(&self.root, &job.spec.run, set);
        }
        Ok(())
    }

    pub(super) async fn run_setup(
        &self,
        job: &Job,
        setup: &VerifyCommand,
        script: Option<&Resolved>,
    ) -> bool {
        let run = job.spec.run.as_str();
        let cmd = setup_unit(run, &job.places, setup, &job.setup_net);
        let limit = (setup.timeout_s.into(), COMMAND_GRACE_S);
        let mut result = self.timed(&cmd, run, SETUP_STEP, limit).await;
        script.inspect(|s| s.fill(&mut result));
        let ok = passed(&result);
        let set = |status: &mut Status| status.setup = Some(result);
        self.shared.update(&self.root, run, set) && ok
    }

    pub(super) async fn run_check(&self, job: &Job, check: &VerifyCheck) -> VerifyCheckResult {
        let run = job.spec.run.as_str();
        let step = format!("check-{}", check.id);
        let cmd = check_unit(run, &job.places, check);
        let limit = (check.timeout_s.into(), COMMAND_GRACE_S);
        let mut result = self.timed(&cmd, run, &step, limit).await;
        result.id.clone_from(&check.id);
        result
    }

    pub(super) async fn timed(
        &self,
        cmd: &Cmd,
        run: &str,
        step: &str,
        limit: (u64, u64),
    ) -> VerifyCheckResult {
        let (timeout, grace) = (Duration::from_secs(limit.0), Duration::from_secs(limit.1));
        let id = step.to_string();
        let started = Instant::now();
        let max = OUTPUT_TAIL_MAX_BYTES;
        let Some(out) = self.run_unit(cmd, run, step, timeout + grace, max).await else {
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
            ..Default::default()
        }
    }

    pub(super) async fn run_unit(
        &self,
        cmd: &Cmd,
        run: &str,
        step: &str,
        deadline: Duration,
        max_stdout: usize,
    ) -> Option<Limited> {
        let limits = Limits {
            timeout: deadline,
            max_stdout,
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

    async fn run_logged(&self, cmd: &Cmd) {
        if let Err(e) = run_ok(self.host.as_ref(), cmd).await {
            tracing::warn!(error = %e, "verify cleanup command failed");
        }
    }
}
