//! Sub-agent workspaces: a folder of its own for a sub-agent at `~/.sub-agents/<sub_agent_id>` in
//! the agent's home, a git worktree on a new branch or a plain folder. Everything that touches the
//! home runs as the agent in a transient unit with no network; root only looks through
//! `safe_fs`. What those units print is the agent's text: it is parsed strictly, never logged.
//!
//! No agent-controlled code runs in those units: their `PATH` is fixed, and every `worktree add`,
//! `worktree remove` and `status` goes through [`DesktopManager::guarded_git`], which overrides
//! the filters the repository's config names and refuses one that names a merge driver. Stated
//! limit: the probe and the command are two commands, so a config written between them is not
//! seen; closing that needs a private view of the repository's config inside the unit.

use std::collections::HashMap;
use std::future::Future;
use std::os::unix::fs::MetadataExt;
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use super::input::{is_ulid, slice_name, user_name, validate_agent};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, Limits};
use crate::shared::run_ok;

#[path = "workspace_end.rs"]
mod end;
#[path = "workspace_filters.rs"]
mod filters;
#[path = "workspace_merge.rs"]
mod merge;
#[path = "repo_facts.rs"]
mod repo_facts;
#[path = "repo_facts_stage.rs"]
mod repo_facts_stage;
#[path = "workspace_target.rs"]
mod target;

pub use merge::{BranchOutcome, BranchResult, MergedWorkspaces, TargetOutcome};
use target::{
    base_ref_ok, commit_of, failed, invalid, is_commit_id, marker_answer, marker_json, repo_rel,
    request_id_ok, strings, Target,
};

/// The hardened git wrapper every git call goes through.
const DEVFLOW: &str = "/usr/local/bin/devflow";
/// Parent of the workspaces, relative to the home; the idempotency markers are in `.requests`.
const WORKSPACES_DIR: &str = ".sub-agents";
/// The `PATH` of every workspace unit, set after the sandbox's own: systemd takes the last
/// assignment of a variable, so no folder the agent can write (`~/.local/bin`) is searched.
const UNIT_PATH: &str = "Environment=PATH=/usr/local/bin:/usr/bin:/bin";
/// Bounds of one workspace command; its stderr is dropped.
const UNIT_LIMITS: Limits = Limits {
    timeout: Duration::from_secs(120),
    max_stdout: 64 * 1024,
    max_stderr: 0,
};
/// Writes the marker: `$1` its folder, `$2` the file, `$3` the JSON. Replaced in one rename.
const WRITE_MARKER_SCRIPT: &str =
    r#"umask 077 && mkdir -p -- "$1" && printf %s "$3" > "$2.tmp" && mv -f -- "$2.tmp" "$2""#;

/// Why a workspace could not be made or ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceError {
    /// A request field is malformed, or the repository is not a folder of the agent.
    Invalid(String),
    /// Git ran and failed (devflow exit 1).
    GitFailed,
    /// devflow refused the command (exit 2), git answered something that is not a commit id, or
    /// the workspace path is not the agent's own folder.
    Refused,
    /// There is no git to run (devflow exit 3).
    NoGit,
    /// A command ran past its timeout and was stopped.
    TimedOut,
    /// The branch to merge into is not a branch of the repository.
    TargetMissing,
    /// Refused by a limit, with its code: `repo_grafts`, `repo_too_large` or `repo_facts_busy`.
    Limit(&'static str),
    /// Any other failure of the host or of a command.
    Desktop(DesktopError),
}

/// A result of this module.
type Ws<T> = Result<T, WorkspaceError>;
/// What a git command printed, and whether that reached the host's stdout cap.
type Said = (Vec<u8>, bool);

/// One lock per workspace being prepared or finished, by its absolute path.
static LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(Mutex::default);

/// Runs `work` while holding the lock of `key`: calls for one workspace never interleave. The
/// lock is forgotten once nobody holds or waits for it.
async fn locked<T>(key: String, work: impl Future<Output = T>) -> T {
    let lock = LOCKS
        .lock()
        .unwrap()
        .entry(key.clone())
        .or_default()
        .clone();
    let guard = lock.lock().await;
    let done = work.await;
    drop(guard);
    let mut locks = LOCKS.lock().unwrap();
    // The map's own handle and this one: no other call has it, and none can take it meanwhile.
    if Arc::strong_count(&lock) == 2 {
        locks.remove(&key);
    }
    done
}

/// A workspace that was made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedWorkspace {
    /// `~/.sub-agents/<sub_agent_id>`.
    pub path: String,
    /// `worktree` or `folder`.
    pub kind: String,
    /// `sub/<sub_agent_id>`; empty for a folder.
    pub branch: String,
    /// The commit the branch starts at; empty for a folder.
    pub base_sha: String,
}

/// How a workspace ended.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FinishedWorkspace {
    /// The workspace holds changes and was left in place.
    pub kept: bool,
    /// The commit of the workspace's branch when a worktree was kept (the folder's HEAD when the
    /// branch is gone); empty otherwise.
    pub head_sha: String,
}

impl DesktopManager {
    /// Makes the sub-agent's workspace `~/.sub-agents/<sub_agent_id>`: a worktree of the
    /// repository `repo_path` on the new branch `sub/<sub_agent_id>` from `base_ref`, or a plain
    /// folder when `repo_path` is empty. A `request_id` seen before answers what it answered.
    pub async fn prepare_workspace(
        &self,
        agent_id: &str,
        sub_agent_id: &str,
        repo_path: &str,
        base_ref: &str,
        request_id: &str,
    ) -> Result<PreparedWorkspace, WorkspaceError> {
        let target = self.workspace_target(agent_id, sub_agent_id)?;
        let repo = repo_rel(repo_path)?;
        if repo.is_some() && !base_ref_ok(base_ref) {
            return Err(invalid("base_ref is malformed"));
        }
        if !request_id_ok(request_id) {
            return Err(invalid("request_id is malformed"));
        }
        let t = target.ok_or_else(|| invalid("the agent has no home"))?;
        let work = self.prepare_locked(&t, repo, base_ref, request_id);
        locked(t.dir(), work).await
    }

    /// [`Self::prepare_workspace`] for a validated request, under the workspace's lock.
    async fn prepare_locked(
        &self,
        t: &Target,
        repo: Option<&str>,
        base_ref: &str,
        request_id: &str,
    ) -> Ws<PreparedWorkspace> {
        let requests = format!("{}/{WORKSPACES_DIR}/.requests", t.home);
        let marker = format!("{requests}/{request_id}");
        let cat = strings(&["/bin/cat", "--", &marker]);
        let (status, stdout, _) = self.run_unit(t, &cat, UNIT_LIMITS).await?;
        if let Some(known) = marker_answer(t, &stdout).filter(|_| status == 0) {
            return Ok(known);
        }
        let made = self.make_workspace(t, repo, base_ref).await?;
        let mut argv = strings(&["/bin/sh", "-c", WRITE_MARKER_SCRIPT, "sh"]);
        argv.extend([requests, marker, marker_json(&made)]);
        match self.run_unit(t, &argv, UNIT_LIMITS).await?.0 {
            0 => Ok(made),
            status => Err(failed("write the workspace marker", status)),
        }
    }

    /// Ends the sub-agent's workspace: one that changed since `base_sha` (a worktree) or holds
    /// anything (a folder, `repo_path` empty) is kept, any other is removed, a worktree with its
    /// branch. A workspace that does not exist is already ended, unless its branch holds commits.
    pub async fn finish_workspace(
        &self,
        agent_id: &str,
        sub_agent_id: &str,
        base_sha: &str,
        repo_path: &str,
    ) -> Result<FinishedWorkspace, WorkspaceError> {
        let target = self.workspace_target(agent_id, sub_agent_id)?;
        let repo = repo_rel(repo_path)?;
        if !base_sha.is_empty() && !is_commit_id(base_sha) {
            return Err(invalid("base_sha is malformed"));
        }
        match target {
            Some(t) => locked(t.dir(), self.end_workspace(&t, repo, base_sha)).await,
            None => Ok(FinishedWorkspace::default()),
        }
    }

    /// Ends the workspace of `t`, under its lock: a worktree of the repository `repo`, or a folder.
    async fn end_workspace(
        &self,
        t: &Target,
        repo: Option<&str>,
        base_sha: &str,
    ) -> Ws<FinishedWorkspace> {
        if let Some(rel) = repo {
            return self.end_worktree(t, &t.repo(rel)?, base_sha).await;
        }
        if !t.exists()? {
            return Ok(FinishedWorkspace::default());
        }
        // The exit is not trusted: whether the folder is gone is read back.
        let rmdir = strings(&["/bin/rmdir", "--", &t.dir()]);
        self.run_unit(t, &rmdir, UNIT_LIMITS).await?;
        let (kept, head_sha) = (t.exists()?, String::new());
        Ok(FinishedWorkspace { kept, head_sha })
    }

    /// The validated ids as a [`Target`]; `None` when the agent has no home.
    fn workspace_target(&self, agent_id: &str, sub_agent_id: &str) -> Ws<Option<Target>> {
        let id = validate_agent(agent_id).map_err(|_| invalid("agent_id must be a ULID"))?;
        if !is_ulid(sub_agent_id) {
            return Err(invalid("sub_agent_id must be a ULID"));
        }
        let sub = sub_agent_id.to_ascii_lowercase();
        let home = self.home(&user_name(&id));
        // The home's own owner, read without following a link, is taken to be the agent.
        let owner = std::fs::symlink_metadata(&home).ok();
        Ok(owner.map(|owner| Target {
            id,
            home,
            uid: owner.uid(),
            rel: format!("{WORKSPACES_DIR}/{sub}"),
            branch: format!("sub/{sub}"),
        }))
    }

    /// Makes the worktree of the repository `repo` from `base_ref`, or the plain folder (`None`).
    async fn make_workspace(
        &self,
        t: &Target,
        repo: Option<&str>,
        base_ref: &str,
    ) -> Ws<PreparedWorkspace> {
        let dir = t.dir();
        let base_sha = if let Some(rel) = repo {
            let repo = t.repo(rel)?;
            let spec = format!("{base_ref}^{{commit}}");
            let verify = ["rev-parse", "--verify", &spec];
            let sha = commit_of(&self.git(t, &repo, &verify).await?)?;
            // An earlier call made it and lost its marker: the same answer, nothing added.
            if !(t.exists()? && self.is_worktree_at(t, &dir, &sha).await?) {
                let add = ["worktree", "add", "-b", &t.branch, &dir, &sha];
                self.guarded_git(t, &repo, &repo, &add).await?;
            }
            Some(sha)
        } else {
            let install = "/usr/bin/install";
            let argv = strings(&[install, "-d", "-m", "0700", "--", &dir]);
            match self.run_unit(t, &argv, UNIT_LIMITS).await?.0 {
                0 => None,
                status => return Err(failed(install, status)),
            }
        };
        // The command's exit alone proves nothing: a planted link could have taken the write.
        if t.exists()? {
            Ok(t.answer(base_sha))
        } else {
            Err(WorkspaceError::Refused)
        }
    }

    /// Whether the existing workspace is the worktree on its branch at the commit `sha`. A git
    /// that fails there says no: the folder is not that worktree.
    async fn is_worktree_at(&self, t: &Target, dir: &str, sha: &str) -> Ws<bool> {
        let branch = t.branch_ref();
        let probes = [
            (vec!["rev-parse", "HEAD"], sha),
            (vec!["symbolic-ref", "HEAD"], branch.as_str()),
        ];
        for (args, want) in probes {
            match self.git(t, dir, &args).await {
                Ok(said) if said == format!("{want}\n").as_bytes() => {}
                Err(WorkspaceError::TimedOut) => return Err(WorkspaceError::TimedOut),
                _ => return Ok(false),
            }
        }
        Ok(true)
    }

    /// Runs the git command `args` in `run_in` with every filter overridden that the config of
    /// the folder `config_of` names: the probe runs there immediately before, never cached. A
    /// probe that fails is a refusal, never "no filters". Every `worktree add`, `worktree remove`
    /// and `status` goes through here; ref and object plumbing starts no filter and does not.
    async fn guarded_git(
        &self,
        t: &Target,
        config_of: &str,
        run_in: &str,
        args: &[&str],
    ) -> Ws<Vec<u8>> {
        let front = self.guard(t, config_of, UNIT_LIMITS).await?;
        let line: Vec<&str> = front
            .iter()
            .map(String::as_str)
            .chain(args.iter().copied())
            .collect();
        self.git(t, run_in, &line).await
    }

    /// The probe of the config of the folder `config_of`, within `limits`: the overrides to put
    /// before a git subcommand. A probe that fails is a refusal, and so is a merge driver.
    async fn guard(&self, t: &Target, config_of: &str, limits: Limits) -> Ws<Vec<String>> {
        let probed = self.git_out(t, config_of, &filters::GUARD_PROBE, limits);
        match probed.await {
            Err(WorkspaceError::GitFailed) => Err(WorkspaceError::Refused),
            probed => probed.and_then(|(said, cut)| filters::overrides(&said, cut)),
        }
    }

    /// Runs `git <args>` on the repository at the absolute path `repo`, as the agent through
    /// devflow; returns what it printed.
    async fn git(&self, t: &Target, repo: &str, args: &[&str]) -> Ws<Vec<u8>> {
        Ok(self.git_out(t, repo, args, UNIT_LIMITS).await?.0)
    }

    /// [`Self::git`] within `max`, with whether the answer reached the host's stdout cap.
    async fn git_out(&self, t: &Target, repo: &str, args: &[&str], max: Limits) -> Ws<Said> {
        let mut command = strings(&[DEVFLOW, "--repo", repo, "git", "--"]);
        command.extend(strings(args));
        match self.run_unit(t, &command, max).await? {
            (0, stdout, cut) => Ok((stdout, cut)),
            (1, ..) => Err(WorkspaceError::GitFailed),
            (2, ..) => Err(WorkspaceError::Refused),
            (3, ..) => Err(WorkspaceError::NoGit),
            (status, ..) => Err(failed(DEVFLOW, status)),
        }
    }

    /// Runs `argv` as the agent in the next workspace unit, within `max`; returns its exit status
    /// (`-1` when a signal killed it), its stdout and whether that reached the cap. At the timeout
    /// the unit is stopped.
    async fn run_unit(&self, t: &Target, argv: &[String], max: Limits) -> Ws<(i32, Vec<u8>, bool)> {
        let n = self.exec_counter.fetch_add(1, Ordering::SeqCst) + 1;
        let unit = format!("magnet-ws-{}-{n}", t.id);
        let cmd = self.workspace_unit(&t.id, &unit, argv);
        let ran = self.host.run_limited(&cmd, &max).await;
        let out = ran.map_err(|e| WorkspaceError::Desktop(e.into()))?;
        if !out.timed_out {
            return Ok((out.status.unwrap_or(-1), out.stdout, out.stdout_truncated));
        }
        let unit = format!("{unit}.service");
        tracing::warn!(user = %user_name(&t.id), unit, "workspace command timed out");
        let stop = Cmd::new("systemctl", ["stop", unit.as_str()]);
        if let Err(e) = run_ok(self.host.as_ref(), &stop).await {
            tracing::error!(unit, error = %e, "cannot stop the timed-out workspace unit");
        }
        Err(WorkspaceError::TimedOut)
    }

    /// The `systemd-run` invocation of one workspace command: `argv` as the agent in its home,
    /// with the `exec` sandbox, no network and the fixed [`UNIT_PATH`]. Public for the tests that
    /// pin its sandbox.
    #[must_use]
    pub fn workspace_unit(&self, id: &str, unit: &str, argv: &[String]) -> Cmd {
        let (user, slice) = (user_name(id), slice_name(id));
        let mut line = vec![
            format!("--unit={unit}"),
            format!("--slice={slice}"),
            format!("--uid={user}"),
            format!("--gid={user}"),
        ];
        line.extend(strings(&["--collect", "--quiet", "--wait", "--pipe"]));
        line.push(format!("--working-directory={}", self.home(&user)));
        // The runtime cap is a backstop past the daemon's own timeout.
        let own = ["PrivateNetwork=yes", "RuntimeMaxSec=125", UNIT_PATH].map(String::from);
        let props = self.sandbox_props(&user, false).into_iter().chain(own);
        line.extend(props.flat_map(|p| ["--property".to_string(), p]));
        line.push("--".into());
        // systemd expands `${VAR}` and `$$` in the argv it runs; `$$` passes one `$` through.
        line.extend(argv.iter().map(|a| a.replace('$', "$$")));
        Cmd::new("systemd-run", line)
    }
}

#[cfg(test)]
#[path = "workspace_repair_tests.rs"]
mod repair_tests;
#[cfg(test)]
#[path = "workspace_safety_tests.rs"]
mod safety_tests;
#[cfg(test)]
#[path = "workspace_tests.rs"]
mod tests;
