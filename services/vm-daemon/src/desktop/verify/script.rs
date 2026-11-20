//! What binds a checked run to the scripts the user approved: each command's script is resolved
//! in the tree by devflow, as the verify user and offline, and compared with the request's
//! expected hash. A command whose script changed, or could not be resolved, never runs, bound or
//! not. The script is resolved again after the tree was restored before each check, so a setup
//! or an earlier check that rewrote it is caught.

use std::time::Duration;

use guard_proto::vmdaemon::v1::{VerifyCheck, VerifyCheckResult, VerifyCommand};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::caches::Places;
use super::report::{keep_report, RUN_REPORT_BUDGET};
use super::stage::{restore_unit, TREE_STEP_TIMEOUT_S};
use super::tree::{passed, Job, Worker, TREE_FAILED};
use super::units::{unit, SETUP_STEP};
use crate::host::Cmd;

/// The devflow the image installs; root's, so the verify user cannot change it.
const DEVFLOW: &str = "/usr/local/bin/devflow";
/// Time limit of a script unit, in seconds.
const SCRIPT_TIMEOUT_S: u64 = 30;
/// Most bytes of a resolved script.
const SCRIPT_TEXT_MAX_BYTES: usize = 16_384;
/// Most bytes of devflow's answer that are read: room for the longest script, escaped.
const SCRIPT_STDOUT_MAX_BYTES: usize = 128 * 1024;
/// The step of the unit that resolves the setup's script; no check's step can be named so.
const SETUP_SCRIPT_STEP: &str = "setup-script";
/// `error` of a checked run whose setup script is not the one the request expects.
pub(super) const SETUP_CHANGED: &str = "setup_script_changed";
/// `error` of a checked run whose setup has no expected hash and whose script cannot be
/// resolved: a setup that binds nothing must still resolve to a script.
pub(super) const SETUP_UNRESOLVED: &str = "setup_script_unresolved";

/// The script a command resolved to in the tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Resolved {
    /// The script's text.
    pub(crate) text: String,
    /// The lowercase hex sha256 of `text`, computed here; the hash of the empty text when the
    /// command resolves to no script.
    pub(crate) sha256: String,
}

impl Resolved {
    /// Records the script on `result`.
    pub(super) fn fill(&self, result: &mut VerifyCheckResult) {
        result.script_text.clone_from(&self.text);
        result.script_sha256.clone_from(&self.sha256);
    }
}

/// The unit of `step` that resolves `command`: `devflow script --machine` in the tree, with the
/// command as one argument and never through a shell. No network, the tree read-only, no cache.
fn resolver_unit(run: &str, places: &Places, step: &str, command: &str) -> Cmd {
    let tree = places.tree();
    let argv = [
        DEVFLOW,
        "--repo",
        &tree,
        "script",
        "--machine",
        "--",
        command,
    ];
    let props = vec![
        "PrivateNetwork=yes".to_string(),
        format!("BindReadOnlyPaths={tree}"),
    ];
    unit(run, step, SCRIPT_TIMEOUT_S, None, props, &argv)
}

/// The unit `script-<check id>` that resolves the script of `check`.
#[must_use]
pub(crate) fn script_unit(run: &str, places: &Places, check: &VerifyCheck) -> Cmd {
    let step = format!("script-{}", check.id);
    resolver_unit(run, places, &step, &check.command)
}

/// The unit that resolves the script of the setup.
#[must_use]
pub(crate) fn setup_script_unit(run: &str, places: &Places, setup: &VerifyCommand) -> Cmd {
    resolver_unit(run, places, SETUP_SCRIPT_STEP, &setup.command)
}

/// The script devflow's `--machine` answer names: `data.text`, hashed here (the printed hash
/// is not trusted), the empty text of a command that names no script included. `None` when
/// the answer is not one object of that shape, its `exit` is not 0 or the text is too long.
#[must_use]
pub(crate) fn parse(stdout: &[u8]) -> Option<Resolved> {
    let v: Value = serde_json::from_slice(stdout).ok()?;
    if v.get("exit")?.as_i64()? != 0 {
        return None;
    }
    let data = v.get("data")?;
    data.get("kind")?.as_str()?;
    let text = data.get("text")?.as_str()?;
    if text.len() > SCRIPT_TEXT_MAX_BYTES {
        return None;
    }
    let sha256 = hex::encode(Sha256::digest(text.as_bytes()));
    let text = text.to_string();
    Some(Resolved { text, sha256 })
}

/// Whether a check bound to `expected` must not run on `resolved`: its script could not be
/// resolved, or `expected` is set and is another hash. An empty `expected` binds nothing.
#[must_use]
pub(crate) fn changed(expected: &str, resolved: Option<&Resolved>) -> bool {
    resolved.is_none_or(|r| !expected.is_empty() && r.sha256 != expected)
}

/// Why the setup must not run, as the run's `error`: [`SETUP_CHANGED`] when it has an expected
/// hash and its script differs or cannot be resolved, [`SETUP_UNRESOLVED`] when it has none and
/// its script cannot be resolved. `None` when it may run.
fn setup_refused(expected: &str, resolved: Option<&Resolved>) -> Option<&'static str> {
    if !expected.is_empty() && changed(expected, resolved) {
        return Some(SETUP_CHANGED);
    }
    resolved.is_none().then_some(SETUP_UNRESOLVED)
}

impl Worker {
    /// Runs the resolver unit `cmd` of `step`; `None` when it did not answer a script.
    async fn resolve(&self, run: &str, step: &str, cmd: &Cmd) -> Option<Resolved> {
        let deadline = Duration::from_secs(SCRIPT_TIMEOUT_S);
        let max = SCRIPT_STDOUT_MAX_BYTES;
        let out = self.run_unit(cmd, run, step, deadline, max).await?;
        let answered = out.status == Some(0) && !out.timed_out && !out.stdout_truncated;
        answered.then(|| parse(&out.stdout)).flatten()
    }

    /// Resolves the script of `check` in the tree.
    async fn resolve_check(&self, job: &Job, check: &VerifyCheck) -> Option<Resolved> {
        let cmd = script_unit(&job.spec.run, &job.places, check);
        let step = format!("script-{}", check.id);
        self.resolve(&job.spec.run, &step, &cmd).await
    }

    /// Records the script `check` (the `i`th) resolved to, and whether it changed.
    fn record_script(&self, job: &Job, i: usize, resolved: Option<&Resolved>, changed: bool) {
        let mut result = VerifyCheckResult {
            id: job.spec.checks[i].id.clone(),
            script_changed: changed,
            ..VerifyCheckResult::default()
        };
        resolved.inspect(|r| r.fill(&mut result));
        let set = |status: &mut super::Status| status.results[i] = result;
        self.shared.update(&self.root, &job.spec.run, set);
    }

    /// Resolves the setup's script. When it is refused ([`setup_refused`]), records the setup as
    /// not run with the new script, if any, and answers why: nothing of the run may run.
    async fn bind_setup(
        &self,
        job: &Job,
        setup: &VerifyCommand,
    ) -> Result<Option<Resolved>, &'static str> {
        let run = job.spec.run.as_str();
        let cmd = setup_script_unit(run, &job.places, setup);
        let resolved = self.resolve(run, SETUP_SCRIPT_STEP, &cmd).await;
        let Some(error) = setup_refused(&setup.expected_script_sha256, resolved.as_ref()) else {
            return Ok(resolved);
        };
        let mut result = VerifyCheckResult {
            id: SETUP_STEP.to_string(),
            script_changed: true,
            ..VerifyCheckResult::default()
        };
        resolved.inspect(|r| r.fill(&mut result));
        self.shared
            .update(&self.root, run, |status| status.setup = Some(result));
        Err(error)
    }

    /// Resolves every check's script in request order and records it; which checks may run.
    /// Nothing more is resolved once the run is stopped.
    async fn resolve_all(&self, job: &Job) -> Vec<bool> {
        let mut runs = vec![false; job.spec.checks.len()];
        for (i, check) in job.spec.checks.iter().enumerate() {
            if !self.live(job) {
                break;
            }
            let resolved = self.resolve_check(job, check).await;
            let changed = changed(&check.expected_script_sha256, resolved.as_ref());
            self.record_script(job, i, resolved.as_ref(), changed);
            runs[i] = !changed && !job.spec.resolve_only;
        }
        runs
    }

    /// A checked run once its tree is built: the scripts are resolved first; then the setup runs
    /// when at least one check will, and each check that will runs on a restored tree whose
    /// script was resolved again. The error is the run's `error`.
    pub(super) async fn checked_commands(&self, job: &Job) -> Result<(), &'static str> {
        let setup_script = match &job.spec.setup {
            Some(setup) => self.bind_setup(job, setup).await?,
            None => None,
        };
        let runs = self.resolve_all(job).await;
        if !runs.contains(&true) {
            return Ok(());
        }
        if let Some(setup) = job.spec.setup.as_ref().filter(|_| self.live(job)) {
            if !self.run_setup(job, setup, setup_script.as_ref()).await {
                return Ok(());
            }
        }
        let mut budget = RUN_REPORT_BUDGET;
        for (i, _) in runs.iter().enumerate().filter(|(_, run)| **run) {
            if !self.live(job) {
                return Ok(());
            }
            self.restored_check(job, i, &mut budget).await?;
        }
        Ok(())
    }

    /// Restores the tree, resolves the `i`th check's script again and runs the check only when
    /// it is still the expected one; then keeps its report within `budget`. A failed restore
    /// runs no check and ends the run with [`TREE_FAILED`].
    async fn restored_check(
        &self,
        job: &Job,
        i: usize,
        budget: &mut usize,
    ) -> Result<(), &'static str> {
        let (spec, check) = (&job.spec, &job.spec.checks[i]);
        let run = spec.run.as_str();
        let restore = restore_unit(run, &job.places, &spec.commit, &check.id);
        let step = format!("restore-{}", check.id);
        let restored = self
            .timed(&restore, run, &step, (TREE_STEP_TIMEOUT_S, 0))
            .await;
        if !passed(&restored) {
            let (exit_code, timed_out) = (restored.exit_code, restored.timed_out);
            tracing::warn!(run, step, exit_code, timed_out, "verify restore failed");
            self.shared
                .update(&self.root, run, |s| s.results[i].exit_code = -1);
            return Err(TREE_FAILED);
        }
        let again = self.resolve_check(job, check).await;
        if changed(&check.expected_script_sha256, again.as_ref()) {
            self.record_script(job, i, again.as_ref(), true);
            return Ok(());
        }
        let mut result = self.run_check(job, check).await;
        again.inspect(|r| r.fill(&mut result));
        keep_report(&self.root, job, check, budget, &mut result);
        self.shared
            .update(&self.root, run, |s| s.results[i] = result);
        Ok(())
    }
}

#[cfg(test)]
#[path = "../verify_script_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "../verify_unresolved_tests.rs"]
mod unresolved_tests;
