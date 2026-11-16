//! Verify runs: a clean tree of one commit of an agent's repository, and approved check commands
//! run on it as a system user that is not the agent, so the agent cannot change what is checked.
//! One run at a time per VM, on a background task; the others wait in order. A run's status is
//! kept in memory until it is final and written to its status folder at every change.

mod tree;
mod units;

#[cfg(test)]
#[path = "verify_tests.rs"]
mod tests;
#[cfg(test)]
#[path = "verify_units_tests.rs"]
mod units_tests;

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use guard_proto::vmdaemon::v1::{
    GetVerifyResponse, StartVerifyRequest, VerifyCheckResult, VerifyState,
};
use serde_json::{json, Value};
use tokio::sync::Notify;

use self::tree::{remove_run, Job, Worker};
use self::units::{leftover_runs, setup_net_props, unit_name, validate_run, VerifySpec};
use super::input::{bad_input, is_ulid, user_name};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::Cmd;
use crate::shared::run_ok;
use crate::sync::safe_fs;
use crate::transport::Transport;
use crate::trust;

/// Where the status folders of the runs live: root's, `0700`.
const STATUS_ROOT: &str = "/var/lib/magnet/verify";
/// Name of the status file in a run's status folder.
const STATUS_FILE: &str = "status.json";
/// Most runs that wait for the running one.
const MAX_WAITING: usize = 8;
/// How many status folders a daemon start keeps: the newest by run id.
const KEPT_STATUS_FOLDERS: usize = 200;

/// The status of a run, in the form `GetVerify` answers.
type Status = GetVerifyResponse;

/// State of the verify runs.
#[derive(Debug, Default)]
pub(super) struct VerifyRuns {
    /// Where the status folders live; `None` is [`STATUS_ROOT`].
    status_root: Option<PathBuf>,
    /// The runs and their queue, shared with the worker task.
    shared: Arc<Shared>,
    /// The uid that owns the daemon's own folders: root's, 0.
    owner: u32,
}

impl VerifyRuns {
    fn root(&self) -> PathBuf {
        let root = self.status_root.clone();
        root.unwrap_or_else(|| PathBuf::from(STATUS_ROOT))
    }
}

/// The runs and their queue.
#[derive(Debug, Default)]
struct Shared {
    state: Mutex<State>,
    /// Wakes the worker when a run was stopped.
    stop: Notify,
}

#[derive(Debug, Default)]
struct State {
    /// Status of every run that is not final yet, or whose final status could not be written.
    runs: HashMap<String, Status>,
    /// The runs that wait, in order.
    queue: VecDeque<Job>,
    /// The run the worker holds; `None` when no worker runs.
    active: Option<String>,
}

impl State {
    /// The status of a run the daemon knows: from memory, else from its status file.
    fn known(&self, root: &Path, run: &str) -> Option<Status> {
        let on_disk = || status_of(&fs::read_to_string(status_path(root, run)).ok()?);
        self.runs.get(run).cloned().or_else(on_disk)
    }

    /// Records a run that was just accepted in `begin`: nothing of it ran yet.
    fn record(&mut self, root: &Path, spec: &VerifySpec, begin: VerifyState) {
        let not_run = |id: &str| VerifyCheckResult {
            id: id.to_string(),
            ..VerifyCheckResult::default()
        };
        let status = Status {
            state: begin.into(),
            setup: spec.setup.as_ref().map(|_| not_run("setup")),
            results: spec.checks.iter().map(|c| not_run(&c.id)).collect(),
            ..Status::default()
        };
        if let Err(e) = write_status(root, &spec.run, &status) {
            tracing::warn!(run = %spec.run, error = %e, "cannot write the verify status");
        }
        self.runs.insert(spec.run.clone(), status);
    }
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }

    /// Whether the run is neither stopped nor finished.
    fn live(&self, run: &str) -> bool {
        let state = self.lock();
        state.runs.get(run).is_some_and(|s| !is_done(s))
    }

    /// Returns once the run is stopped or finished.
    async fn stopped(&self, run: &str) {
        loop {
            let woken = self.stop.notified();
            tokio::pin!(woken);
            woken.as_mut().enable();
            if !self.live(run) {
                return;
            }
            woken.await;
        }
    }

    /// Applies `change` to the status of a run that is not final and writes it under `root`;
    /// false, with nothing changed, for any other run. A final status that was written leaves
    /// the memory.
    fn update(&self, root: &Path, run: &str, change: impl FnOnce(&mut Status)) -> bool {
        let mut state = self.lock();
        let Some(status) = state.runs.get_mut(run).filter(|s| !is_done(s)) else {
            return false;
        };
        change(status);
        let saved = write_status(root, run, status);
        let done = is_done(status);
        if let Err(e) = &saved {
            tracing::warn!(run, error = %e, "cannot write the verify status");
        } else if done {
            state.runs.remove(run);
        }
        true
    }

    /// Hands the worker the next waiting run, now `RUNNING`; `None` ends the worker.
    fn advance(&self, root: &Path) -> Option<Job> {
        let next = {
            let mut state = self.lock();
            let next = state.queue.pop_front();
            state.active = next.as_ref().map(|job| job.spec.run.clone());
            next
        };
        if let Some(job) = &next {
            self.update(root, &job.spec.run, |s| s.set_state(VerifyState::Running));
        }
        next
    }
}

fn is_done(status: &Status) -> bool {
    status.state() == VerifyState::Done
}

fn result_json(r: &VerifyCheckResult) -> Value {
    json!({
        "id": r.id,
        "exit_code": r.exit_code,
        "duration_ms": r.duration_ms,
        "output_tail": r.output_tail,
        "timed_out": r.timed_out,
        "ran": r.ran,
    })
}

fn result_of(v: &Value) -> Option<VerifyCheckResult> {
    Some(VerifyCheckResult {
        id: v.get("id")?.as_str()?.to_string(),
        exit_code: i32::try_from(v.get("exit_code")?.as_i64()?).ok()?,
        duration_ms: v.get("duration_ms")?.as_i64()?,
        output_tail: v.get("output_tail")?.as_str()?.to_string(),
        timed_out: v.get("timed_out")?.as_bool()?,
        ran: v.get("ran")?.as_bool()?,
    })
}

/// The status a status file holds. Only a final one is taken as it is: a file that says
/// `QUEUED` or `RUNNING` is of a run a daemon restart lost.
fn status_of(text: &str) -> Option<Status> {
    let v: Value = serde_json::from_str(text).ok()?;
    let state = match VerifyState::from_str_name(v.get("state")?.as_str()?)? {
        VerifyState::Done => VerifyState::Done,
        _ => VerifyState::Lost,
    };
    let setup = match v.get("setup")? {
        Value::Null => None,
        setup => Some(result_of(setup)?),
    };
    let results = v.get("results")?.as_array()?.iter().map(result_of);
    Some(Status {
        state: state.into(),
        setup,
        results: results.collect::<Option<_>>()?,
        stopped: v.get("stopped")?.as_bool()?,
        error: v.get("error")?.as_str()?.to_string(),
    })
}

fn status_path(root: &Path, run: &str) -> PathBuf {
    root.join(run).join(STATUS_FILE)
}

/// Writes the status file of `run`, whole or not at all, making its `0700` folders.
fn write_status(root: &Path, run: &str, status: &Status) -> io::Result<()> {
    let text = json!({
        "state": status.state().as_str_name(),
        "setup": status.setup.as_ref().map(result_json),
        "results": status.results.iter().map(result_json).collect::<Vec<_>>(),
        "stopped": status.stopped,
        "error": status.error,
    });
    let mut dirs = fs::DirBuilder::new();
    dirs.recursive(true).mode(0o700).create(root.join(run))?;
    let tmp = root.join(run).join(format!("{STATUS_FILE}.tmp"));
    fs::write(&tmp, text.to_string())?;
    fs::rename(tmp, status_path(root, run))
}

/// Deletes all but the [`KEPT_STATUS_FOLDERS`] newest status folders. Run ids are ULIDs, so
/// their order is their age.
fn prune(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let names = entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok());
    let mut runs: Vec<String> = names.filter(|n| is_ulid(&n.to_ascii_uppercase())).collect();
    runs.sort_unstable_by(|a, b| b.cmp(a));
    for old in runs.iter().skip(KEPT_STATUS_FOLDERS) {
        if let Err(e) = fs::remove_dir_all(root.join(old)) {
            tracing::warn!(run = %old, error = %e, "cannot remove an old verify status");
        }
    }
}

impl DesktopManager {
    /// Checks every value of a `StartVerify`; the repository is checked by [`Self::start_verify`].
    pub(crate) fn verify_spec(req: StartVerifyRequest) -> Result<VerifySpec, DesktopError> {
        VerifySpec::parse(req)
    }

    /// Whether a run may have a setup: only the vsock transport has the registries namespace.
    pub(crate) fn verify_setup_allowed(&self) -> bool {
        self.cfg.transport == Transport::Vsock
    }

    /// Accepts the run and answers its state: `RUNNING` when no other run is, else `QUEUED`.
    /// A run that is already known answers its current state and starts nothing. `None` when
    /// [`MAX_WAITING`] runs wait already.
    pub(crate) async fn start_verify(
        &self,
        spec: VerifySpec,
    ) -> Result<Option<VerifyState>, DesktopError> {
        if let Some(known) = self.known_verify(&spec.run).await {
            return Ok(Some(known.state()));
        }
        let Some(uid) = self.home_owner(&user_name(&spec.agent)).await? else {
            return Err(bad_input("the agent has no home"));
        };
        let repo = self.agent_repo(&spec, uid)?;
        let setup_net = if spec.has_setup() {
            let netns = self.registries_netns(&spec.agent).await?;
            setup_net_props(&netns, self.network_props(), trust::ca_env(Path::new("/")))
        } else {
            Vec::new()
        };
        Ok(self.enqueue(spec, repo, setup_net))
    }

    /// The absolute path of the run's repository: a directory of the agent (`uid`) with no
    /// symlink anywhere in its path. The agent's home is opened in no other way.
    fn agent_repo(&self, spec: &VerifySpec, uid: u32) -> Result<String, DesktopError> {
        let home = self.home(&user_name(&spec.agent));
        match safe_fs::open_read(Path::new(&home), &spec.repo_rel) {
            Ok(Some(opened)) if opened.is_dir && opened.uid == uid => {
                Ok(format!("{home}/{}", spec.repo_rel))
            }
            _ => Err(bad_input("the repository is not a directory of the agent")),
        }
    }

    /// Records the run and starts the worker when none runs. See [`Self::start_verify`].
    fn enqueue(&self, spec: VerifySpec, repo: String, net: Vec<String>) -> Option<VerifyState> {
        let (root, shared) = (self.verify.root(), &self.verify.shared);
        let mut state = shared.lock();
        if let Some(known) = state.known(&root, &spec.run) {
            return Some(known.state());
        }
        let idle = state.active.is_none();
        if !idle && state.queue.len() >= MAX_WAITING {
            return None;
        }
        let begin = if idle {
            VerifyState::Running
        } else {
            VerifyState::Queued
        };
        state.record(&root, &spec, begin);
        let run = spec.run.clone();
        let job = Job::new(&self.cfg.home_root, spec, repo, net);
        if idle {
            state.active = Some(run);
            let worker = Worker::new(self.host.clone(), self.cfg.clone(), shared.clone(), root);
            tokio::spawn(worker.work(job));
        } else {
            state.queue.push_back(job);
        }
        Some(begin)
    }

    /// The status of a run the daemon knows: from memory, else from its status file.
    async fn known_verify(&self, run: &str) -> Option<Status> {
        let in_memory = self.verify.shared.lock().runs.get(run).cloned();
        if in_memory.is_some() {
            return in_memory;
        }
        let path = status_path(&self.verify.root(), run);
        status_of(&tokio::fs::read_to_string(path).await.ok()?)
    }

    /// The state and results of a run: `UNKNOWN` for one the daemon does not know, `LOST` for
    /// one a daemon restart ended.
    pub(crate) async fn get_verify(&self, run_id: &str) -> Result<Status, DesktopError> {
        let run = validate_run(run_id)?;
        let unknown = || Status {
            state: VerifyState::Unknown.into(),
            ..Status::default()
        };
        Ok(self.known_verify(&run).await.unwrap_or_else(unknown))
    }

    /// Stops a run: it is `DONE` and `stopped` at once, its units are stopped (the worker also
    /// stops the unit it holds by its exact name), and no later check runs (those keep
    /// `ran = false`). An unknown or finished run is left alone.
    pub(crate) async fn stop_verify(&self, run_id: &str) -> Result<(), DesktopError> {
        let run = validate_run(run_id)?;
        let shared = &self.verify.shared;
        let active = {
            let mut state = shared.lock();
            state.queue.retain(|job| job.spec.run != run);
            state.active.as_deref() == Some(run.as_str())
        };
        let stopped = shared.update(&self.verify.root(), &run, |status| {
            status.set_state(VerifyState::Done);
            status.stopped = true;
        });
        shared.stop.notify_waiters();
        if stopped && active {
            let units = format!("{}.service", unit_name(&run, "*"));
            let out = self
                .host
                .run(&Cmd::new("systemctl", ["stop", &units]))
                .await?;
            if !out.ok() {
                tracing::warn!(run, status = out.status, "cannot stop the verify units");
            }
        }
        Ok(())
    }

    /// At a daemon start: stops the verify units a previous daemon left running (their runs are
    /// `LOST`), deletes the run folders it left and keeps only the newest status folders. Errors
    /// are logged.
    pub async fn stop_leftover_verify_units(&self) {
        let stop = Cmd::new("systemctl", ["stop", "magnet-verify-*.service"]);
        if let Err(e) = run_ok(self.host.as_ref(), &stop).await {
            tracing::warn!(error = %e, "cannot stop leftover verify units");
        }
        for run_dir in leftover_runs(&self.cfg.home_root, self.verify.owner) {
            if let Err(e) = run_ok(self.host.as_ref(), &remove_run(&run_dir)).await {
                tracing::warn!(run_dir, error = %e, "cannot remove a leftover verify run");
            }
        }
        prune(&self.verify.root());
    }
}
