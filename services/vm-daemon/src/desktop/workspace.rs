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

const DEVFLOW: &str = "/usr/local/bin/devflow";
const WORKSPACES_DIR: &str = ".sub-agents";
const UNIT_PATH: &str = "Environment=PATH=/usr/local/bin:/usr/bin:/bin";
const UNIT_LIMITS: Limits = Limits {
    timeout: Duration::from_secs(120),
    max_stdout: 64 * 1024,
    max_stderr: 0,
};
const WRITE_MARKER_SCRIPT: &str =
    r#"umask 077 && mkdir -p -- "$1" && printf %s "$3" > "$2.tmp" && mv -f -- "$2.tmp" "$2""#;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceError {
    Invalid(String),
    GitFailed,
    Refused,
    NoGit,
    TimedOut,
    TargetMissing,
    Limit(&'static str),
    Desktop(DesktopError),
}

type Ws<T> = Result<T, WorkspaceError>;
type Said = (Vec<u8>, bool);

static LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(Mutex::default);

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
    if Arc::strong_count(&lock) == 2 {
        locks.remove(&key);
    }
    done
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedWorkspace {
    pub path: String,
    pub kind: String,
    pub branch: String,
    pub base_sha: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FinishedWorkspace {
    pub kept: bool,
    pub head_sha: String,
}

impl DesktopManager {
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
        let rmdir = strings(&["/bin/rmdir", "--", &t.dir()]);
        self.run_unit(t, &rmdir, UNIT_LIMITS).await?;
        let (kept, head_sha) = (t.exists()?, String::new());
        Ok(FinishedWorkspace { kept, head_sha })
    }

    fn workspace_target(&self, agent_id: &str, sub_agent_id: &str) -> Ws<Option<Target>> {
        let id = validate_agent(agent_id).map_err(|_| invalid("agent_id must be a ULID"))?;
        if !is_ulid(sub_agent_id) {
            return Err(invalid("sub_agent_id must be a ULID"));
        }
        let sub = sub_agent_id.to_ascii_lowercase();
        let home = self.home(&user_name(&id));
        let owner = std::fs::symlink_metadata(&home).ok();
        Ok(owner.map(|owner| Target {
            id,
            home,
            uid: owner.uid(),
            rel: format!("{WORKSPACES_DIR}/{sub}"),
            branch: format!("sub/{sub}"),
        }))
    }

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
        if t.exists()? {
            Ok(t.answer(base_sha))
        } else {
            Err(WorkspaceError::Refused)
        }
    }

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

    async fn guard(&self, t: &Target, config_of: &str, limits: Limits) -> Ws<Vec<String>> {
        let probed = self.git_out(t, config_of, &filters::GUARD_PROBE, limits);
        match probed.await {
            Err(WorkspaceError::GitFailed) => Err(WorkspaceError::Refused),
            probed => probed.and_then(|(said, cut)| filters::overrides(&said, cut)),
        }
    }

    async fn git(&self, t: &Target, repo: &str, args: &[&str]) -> Ws<Vec<u8>> {
        Ok(self.git_out(t, repo, args, UNIT_LIMITS).await?.0)
    }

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
        let own = ["PrivateNetwork=yes", "RuntimeMaxSec=125", UNIT_PATH].map(String::from);
        let props = self.sandbox_props(&user, false).into_iter().chain(own);
        line.extend(props.flat_map(|p| ["--property".to_string(), p]));
        line.push("--".into());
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
