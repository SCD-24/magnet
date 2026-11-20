//! Step two of `RepoFacts`, as the verify user: a fresh bare repository in a run folder of its
//! own, the commits fetched into it with their full history, and the facts computed there with no
//! network. No command of this step reads a git config the agent wrote; only the serving side of
//! the fetch runs in the agent's repository.

use std::collections::HashSet;
use std::io::{self, ErrorKind};
use std::path::Path;
use std::time::Duration;

use guard_proto::vmdaemon::v1::{RepoFactsRequest, RepoFactsResponse};
use tokio::time::Instant;

use super::super::session::DesktopManager;
use super::super::verify::caches::Places;
use super::super::verify::stage::{
    facts_dirs, facts_fetch_unit, facts_query_unit, init_unit, FACTS_STAGE_MAX_BYTES,
};
use super::super::verify::tree::slice_limits;
use super::super::verify::units::unit_name;
use super::repo_facts::{left, READ_MAX_BYTES, REPO_TOO_LARGE};
use super::target::{commit_of, failed};
use super::{WorkspaceError, Ws, DEVFLOW};
use crate::host::{Cmd, HostError, Limits};
use crate::shared::run_ok;

/// Most bytes of a changes or secrets JSON; a longer one is dropped.
const MAX_JSON_BYTES: usize = 262_144;
/// Bound of all the fetches of one call together.
const FETCH_LIMIT: Duration = Duration::from_secs(150);
/// Bound of each query on the stage.
const QUERY_LIMIT: Duration = Duration::from_secs(60);

/// A fresh bare repository of the verify user, and the agent's repository it fetches from.
pub(super) struct Stage<'a> {
    /// The facts run, a new lowercase ULID: names its folder and its units.
    pub(super) run: String,
    /// The run's places; only its folder and `stage.git` are used.
    pub(super) places: Places,
    /// The agent's repository, absolute: exactly the path that was checked.
    pub(super) repo: &'a str,
    /// When the call ends.
    pub(super) deadline: Instant,
}

impl DesktopManager {
    /// Step two: makes the stage, fetches the commits and computes the facts on it.
    pub(super) async fn stage_facts(
        &self,
        s: &Stage<'_>,
        req: &RepoFactsRequest,
        f: &mut RepoFactsResponse,
    ) -> Ws<()> {
        self.make_stage(s).await?;
        let fetched = self
            .facts_fetch(s, req, &f.head_sha, &f.remote_base_sha)
            .await?;
        let has = |sha: &str| !sha.is_empty() && fetched.contains(sha);
        let (head, base, remote) = (f.head_sha.as_str(), &req.base_sha, &f.remote_base_sha);
        f.base_is_ancestor = has(base) && self.stage_is_ancestor(s, "base", base, head).await;
        f.base_on_remote_base =
            has(base) && has(remote) && self.stage_is_ancestor(s, "remote", base, remote).await;
        for (i, sha) in req.ancestor_shas.iter().enumerate() {
            let step = format!("ancestor-{i}");
            let yes = has(sha) && self.stage_is_ancestor(s, &step, sha, head).await;
            f.ancestors.push(yes);
        }
        f.changes_base_sha = if has(remote) {
            self.stage_merge_base(s, remote, head).await
        } else {
            base.clone()
        };
        let base = &f.changes_base_sha;
        let range = (!base.is_empty()).then(|| format!("{base}..{head}"));
        if req.want_changes {
            (f.changes_json, f.changes_exit) =
                self.stage_scan(s, "changes", range.as_deref()).await;
        }
        if req.want_secrets {
            (f.secrets_json, f.secrets_exit) =
                self.stage_scan(s, "secrets", range.as_deref()).await;
        }
        Ok(())
    }

    /// Caps the verify slice, makes the stage's folders and the empty bare repository.
    async fn make_stage(&self, s: &Stage<'_>) -> Ws<()> {
        let host = self.host.as_ref();
        run_ok(host, &slice_limits(&self.cfg))
            .await
            .map_err(WorkspaceError::Desktop)?;
        for cmd in facts_dirs(&s.places) {
            run_ok(host, &cmd).await.map_err(WorkspaceError::Desktop)?;
        }
        let init = init_unit(&s.run, &s.places);
        match self
            .stage_run(s, "init", &init, Instant::now() + QUERY_LIMIT, 0)
            .await?
        {
            (0, ..) => Ok(()),
            (status, ..) => Err(failed("git init", status)),
        }
    }

    /// Fetches the head and every other commit given, in one fetch; when that fails, the head
    /// alone and then each other commit on its own. Answers the commits on the stage; a head that
    /// cannot be fetched is [`WorkspaceError::GitFailed`].
    async fn facts_fetch(
        &self,
        s: &Stage<'_>,
        req: &RepoFactsRequest,
        head: &str,
        remote: &str,
    ) -> Ws<HashSet<String>> {
        let given = [req.base_sha.as_str(), remote].into_iter();
        let mut wanted = vec![head];
        for sha in given.chain(req.ancestor_shas.iter().map(String::as_str)) {
            if !sha.is_empty() && !wanted.contains(&sha) {
                wanted.push(sha);
            }
        }
        let until = s.deadline.min(Instant::now() + FETCH_LIMIT);
        let mut fetched: HashSet<String> = HashSet::from([head.to_string()]);
        if self.facts_fetch_one(s, "fetch", &wanted, until).await? {
            fetched.extend(wanted.iter().map(|sha| (*sha).to_string()));
            return Ok(fetched);
        }
        if !self
            .facts_fetch_one(s, "fetch-head", &[head], until)
            .await?
        {
            return Err(WorkspaceError::GitFailed);
        }
        for (i, sha) in wanted.iter().enumerate().skip(1) {
            let step = format!("fetch-{i}");
            match self.facts_fetch_one(s, &step, &[sha], until).await {
                Ok(true) => _ = fetched.insert((*sha).to_string()),
                Err(e @ WorkspaceError::Limit(_)) => return Err(e),
                Ok(false) | Err(_) => {}
            }
        }
        Ok(fetched)
    }

    /// Whether one fetch of `commits` into the stage, as the step `step`, succeeded. After it,
    /// whatever it answered, a run folder at its cap is [`REPO_TOO_LARGE`].
    async fn facts_fetch_one(
        &self,
        s: &Stage<'_>,
        step: &str,
        commits: &[&str],
        until: Instant,
    ) -> Ws<bool> {
        let cmd = facts_fetch_unit(&s.run, &s.places, step, s.repo, commits);
        let ran = self.stage_run(s, step, &cmd, until, 0).await;
        let held = run_bytes(Path::new(&s.places.run)).map_err(|e| {
            let e = HostError(format!("measure a repository facts stage: {e}"));
            WorkspaceError::Desktop(e.into())
        })?;
        if held >= FACTS_STAGE_MAX_BYTES {
            return Err(WorkspaceError::Limit(REPO_TOO_LARGE));
        }
        Ok(ran?.0 == 0)
    }

    /// Whether `commit` is an ancestor of `of` on the stage; any failure is no.
    async fn stage_is_ancestor(&self, s: &Stage<'_>, step: &str, commit: &str, of: &str) -> bool {
        let git_dir = format!("--git-dir={}", s.places.stage());
        let argv = ["git", &git_dir, "merge-base", "--is-ancestor", commit, of];
        let cmd = facts_query_unit(&s.run, &s.places, step, &argv);
        let ran = self.stage_run(s, step, &cmd, Instant::now() + QUERY_LIMIT, 0);
        matches!(ran.await, Ok((0, ..)))
    }

    /// The merge base of `a` and `b` on the stage; empty when there is none or git fails.
    async fn stage_merge_base(&self, s: &Stage<'_>, a: &str, b: &str) -> String {
        let git_dir = format!("--git-dir={}", s.places.stage());
        let argv = ["git", &git_dir, "merge-base", a, b];
        let cmd = facts_query_unit(&s.run, &s.places, "merge-base", &argv);
        let until = Instant::now() + QUERY_LIMIT;
        match self
            .stage_run(s, "merge-base", &cmd, until, READ_MAX_BYTES)
            .await
        {
            Ok((0, said, false)) => commit_of(&said).unwrap_or_default(),
            _ => String::new(),
        }
    }

    /// The JSON and exit of `devflow <kind> <range> --machine` on the stage. Empty and `-1` when
    /// there is no range, the unit fails to run, or its answer is cut or not UTF-8.
    async fn stage_scan(&self, s: &Stage<'_>, kind: &str, range: Option<&str>) -> (String, i32) {
        let Some(range) = range else {
            return (String::new(), -1);
        };
        let stage = s.places.stage();
        let argv = [DEVFLOW, "--repo", &stage, kind, range, "--machine"];
        let cmd = facts_query_unit(&s.run, &s.places, kind, &argv);
        let until = Instant::now() + QUERY_LIMIT;
        match self.stage_run(s, kind, &cmd, until, MAX_JSON_BYTES).await {
            Ok((status, json, false)) => match String::from_utf8(json) {
                Ok(json) => (json, status),
                Err(_) => (String::new(), -1),
            },
            _ => (String::new(), -1),
        }
    }

    /// Runs the stage unit `cmd` of `step` until `until` or the call's deadline, keeping `max`
    /// bytes of its stdout: its exit (`-1` when a signal killed it), stdout and whether that was
    /// cut. A unit that did not end is stopped by its exact name.
    async fn stage_run(
        &self,
        s: &Stage<'_>,
        step: &str,
        cmd: &Cmd,
        until: Instant,
        max: usize,
    ) -> Ws<(i32, Vec<u8>, bool)> {
        let limits = Limits {
            timeout: left(until.min(s.deadline)),
            max_stdout: max,
            max_stderr: 0,
        };
        let ran = self.host.run_limited(cmd, &limits).await;
        let out = ran.map_err(|e| WorkspaceError::Desktop(e.into()))?;
        if !out.timed_out {
            return Ok((out.status.unwrap_or(-1), out.stdout, out.stdout_truncated));
        }
        let unit = format!("{}.service", unit_name(&s.run, step));
        let stop_unit = Cmd::new("systemctl", ["stop", unit.as_str()]);
        if let Err(e) = run_ok(self.host.as_ref(), &stop_unit).await {
            tracing::error!(unit, error = %e, "cannot stop the timed-out repository facts unit");
        }
        Err(WorkspaceError::TimedOut)
    }
}

/// The apparent size of every file under the run folder `dir`, no link followed; a missing
/// folder holds nothing.
fn run_bytes(dir: &Path) -> io::Result<u64> {
    let mut total = 0_u64;
    let mut left = vec![dir.to_path_buf()];
    while let Some(next) = left.pop() {
        let meta = match std::fs::symlink_metadata(&next) {
            Err(e) if e.kind() == ErrorKind::NotFound && next == dir => return Ok(0),
            meta => meta?,
        };
        if meta.is_dir() {
            for entry in std::fs::read_dir(&next)? {
                left.push(entry?.path());
            }
        } else {
            total = total.saturating_add(meta.len());
        }
    }
    Ok(total)
}
