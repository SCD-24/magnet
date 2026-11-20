//! `RepoFacts`: what a gate decides on about an agent's repository. Step one reads the head, the
//! remote base and the origin URL as the agent, in its repository, through devflow, with ref and
//! config plumbing only, and refuses a shallow repository or one with grafts. Step two fetches
//! the commits it names with their full history into a fresh bare repository of the verify user
//! and computes everything else there, so no git config the agent wrote is read. What either
//! step prints is the agent's text: it is read strictly and never logged.

use std::collections::HashSet;
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use guard_proto::vmdaemon::v1::{RepoFactsRequest, RepoFactsResponse};
use tokio::time::Instant;

use super::super::input::{user_name, validate_agent};
use super::super::session::DesktopManager;
use super::super::verify::caches::Places;
use super::super::verify::tree::remove_run;
use super::repo_facts_stage::Stage;
use super::target::{commit_of, invalid, is_commit_id, repo_rel, Target};
use super::{WorkspaceError, Ws};
use crate::error::DesktopError;
use crate::host::{Host, HostError, Limits};
use crate::shared::run_ok;
use crate::sync::safe_fs;

/// Most commits one request may test for being ancestors of the head.
const MAX_ANCESTORS: usize = 64;
/// Longest origin URL answered, in bytes.
const MAX_ORIGIN_BYTES: usize = 2048;
/// Bound of the whole call.
const CALL_LIMIT: Duration = Duration::from_secs(240);
/// Bound of each read in the agent's repository.
const READ_LIMIT: Duration = Duration::from_secs(30);
/// Bytes kept of what a read in the agent's repository prints.
pub(super) const READ_MAX_BYTES: usize = 4096;
/// The cache key of the places of a facts run; nothing is kept under it.
const FACTS_KEY: &str = "facts";
/// The digits of a ULID, lowercase.
const ULID_DIGITS: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
/// Code of a shallow repository, or one with grafts: its history can be rewritten.
const REPO_GRAFTS: &str = "repo_grafts";
/// Code of a stage that reached its cap.
pub(super) const REPO_TOO_LARGE: &str = "repo_too_large";
/// Code of a call refused because another one is running.
const REPO_FACTS_BUSY: &str = "repo_facts_busy";

/// The home roots, one per daemon, with a facts call running.
static RUNNING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);

/// The one facts call a daemon runs at a time, held until dropped: also on an error, and when
/// the call's future is dropped.
struct Slot(String);

impl Slot {
    /// Takes the slot of `home_root`; [`REPO_FACTS_BUSY`] while another call holds it, never
    /// waited for.
    fn take(home_root: &str) -> Ws<Self> {
        let mut running = RUNNING.lock().unwrap_or_else(PoisonError::into_inner);
        if running.insert(home_root.to_string()) {
            Ok(Self(home_root.to_string()))
        } else {
            Err(WorkspaceError::Limit(REPO_FACTS_BUSY))
        }
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut running = RUNNING.lock().unwrap_or_else(PoisonError::into_inner);
        running.remove(&self.0);
    }
}

/// Removes the stage `.1` if dropped before the call disarmed it: on a panic, or when the call's
/// future is dropped. Drop cannot wait, so the removal runs on a task of the runtime.
struct StageGuard(Arc<dyn Host>, Option<String>);

impl Drop for StageGuard {
    fn drop(&mut self) {
        let (Some(run), Ok(rt)) = (self.1.take(), tokio::runtime::Handle::try_current()) else {
            return;
        };
        let host = self.0.clone();
        rt.spawn(async move { run_ok(host.as_ref(), &remove_run(&run)).await });
    }
}

impl DesktopManager {
    /// The facts `req` asks for about the agent's repository. Every field is checked before
    /// any command runs, then the daemon's one slot is taken; the stage is removed when the call
    /// ends, also on an error, and by [`StageGuard`] on a panic.
    pub(crate) async fn repo_facts(&self, req: &RepoFactsRequest) -> Ws<RepoFactsResponse> {
        let (id, rel) = check(req)?;
        let _slot = Slot::take(&self.cfg.home_root)?;
        let t = self.facts_target(id)?;
        let repo = t.repo(rel).map_err(|_| WorkspaceError::Refused)?;
        let deadline = Instant::now() + CALL_LIMIT;
        let mut facts = self.read_agent_repo(&t, &repo, req, deadline).await?;
        let run = new_run_id().map_err(WorkspaceError::Desktop)?;
        let home_root = &self.cfg.home_root;
        let places = Places::new(home_root, &t.id, FACTS_KEY, &facts.head_sha, &run);
        let stage = Stage {
            run,
            places,
            repo: &repo,
            deadline,
        };
        let mut guard = StageGuard(self.host.clone(), Some(stage.places.run.clone()));
        let done = self.stage_facts(&stage, req, &mut facts).await;
        guard.1 = None;
        if let Err(e) = run_ok(self.host.as_ref(), &remove_run(&stage.places.run)).await {
            tracing::warn!(error = %e, "cannot remove a repository facts stage");
        }
        done.map(|()| facts)
    }

    /// The agent `id` as a [`Target`] with no workspace; refused when it has no home.
    fn facts_target(&self, id: String) -> Ws<Target> {
        let home = self.home(&user_name(&id));
        // The home's own owner, read without following a link, is taken to be the agent.
        let owner = std::fs::symlink_metadata(&home).map_err(|_| WorkspaceError::Refused)?;
        let (rel, branch) = (String::new(), String::new());
        let uid = owner.uid();
        Ok(Target {
            id,
            home,
            uid,
            rel,
            branch,
        })
    }

    /// Step one, as the agent in its repository `repo`: the head, the shallow and grafts
    /// refusal, the remote base and the origin URL.
    async fn read_agent_repo(
        &self,
        t: &Target,
        repo: &str,
        req: &RepoFactsRequest,
        deadline: Instant,
    ) -> Ws<RepoFactsResponse> {
        let head = if req.branch.is_empty() {
            "HEAD".to_string()
        } else {
            format!("refs/heads/{}", req.branch)
        };
        let said = self
            .facts_read(t, repo, &verify_args(&head), deadline)
            .await?;
        let head_sha = commit_of(&said).map_err(|_| WorkspaceError::GitFailed)?;
        self.refuse_grafts(t, repo, deadline).await?;
        let mut remote_base_sha = String::new();
        if !req.base_ref.is_empty() {
            let remote = format!("refs/remotes/origin/{}", req.base_ref);
            let said = self
                .facts_optional(t, repo, &verify_args(&remote), deadline)
                .await?;
            remote_base_sha = commit_of(&said).unwrap_or_default();
        }
        let url = ["config", "--get", "remote.origin.url"].map(String::from);
        let origin_url = origin_of(&self.facts_optional(t, repo, &url, deadline).await?);
        Ok(RepoFactsResponse {
            head_sha,
            remote_base_sha,
            origin_url,
            ..RepoFactsResponse::default()
        })
    }

    /// Refuses a shallow repository, and one whose grafts file may hold grafts.
    async fn refuse_grafts(&self, t: &Target, repo: &str, deadline: Instant) -> Ws<()> {
        let shallow = ["rev-parse", "--is-shallow-repository"].map(String::from);
        match self
            .facts_read(t, repo, &shallow, deadline)
            .await?
            .as_slice()
        {
            b"false\n" => {}
            b"true\n" => return Err(WorkspaceError::Limit(REPO_GRAFTS)),
            _ => return Err(WorkspaceError::GitFailed),
        }
        let path = ["rev-parse", "--git-path", "info/grafts"].map(String::from);
        if grafted(t, repo, &self.facts_read(t, repo, &path, deadline).await?) {
            return Err(WorkspaceError::Limit(REPO_GRAFTS));
        }
        Ok(())
    }

    /// Runs one read `git <args>` as the agent in `repo`, within [`READ_LIMIT`] and the call's
    /// deadline; an answer that reached the cap is nothing, which no strict shape accepts.
    async fn facts_read(
        &self,
        t: &Target,
        repo: &str,
        args: &[String],
        until: Instant,
    ) -> Ws<Vec<u8>> {
        let limits = Limits {
            timeout: READ_LIMIT.min(left(until)),
            max_stdout: READ_MAX_BYTES,
            max_stderr: 0,
        };
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let (said, cut) = self.git_out(t, repo, &args, limits).await?;
        Ok(if cut { Vec::new() } else { said })
    }

    /// [`Self::facts_read`] where a git that ran and failed (a ref or a key that is not there) is
    /// nothing.
    async fn facts_optional(
        &self,
        t: &Target,
        repo: &str,
        args: &[String],
        until: Instant,
    ) -> Ws<Vec<u8>> {
        match self.facts_read(t, repo, args, until).await {
            Err(WorkspaceError::GitFailed) => Ok(Vec::new()),
            read => read,
        }
    }
}

/// Checks every field of `req` before anything runs: the agent's lowercase id and the
/// repository relative to the home.
fn check(req: &RepoFactsRequest) -> Ws<(String, &str)> {
    let id = validate_agent(&req.agent_id).map_err(|_| invalid("agent_id must be a ULID"))?;
    let rel = repo_rel(&req.repo_path)?.ok_or_else(|| invalid("repo_path is required"))?;
    // git decodes `%` in a `file://` URL after the path was checked.
    if rel.contains('%') {
        return Err(invalid("repo_path must not hold %"));
    }
    if !ref_ok(&req.branch) || !ref_ok(&req.base_ref) {
        return Err(invalid("branch or base_ref is malformed"));
    }
    if !(req.base_sha.is_empty() || is_commit_id(&req.base_sha)) {
        return Err(invalid("base_sha is malformed"));
    }
    let ancestors = &req.ancestor_shas;
    if ancestors.len() > MAX_ANCESTORS || !ancestors.iter().all(|sha| is_commit_id(sha)) {
        return Err(invalid("ancestor_shas is malformed"));
    }
    Ok((id, rel))
}

/// Empty, or `^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$` with no `..` or `//` and not ending in `/`
/// or `.lock`.
pub(super) fn ref_ok(name: &str) -> bool {
    let rest = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-');
    name.is_empty()
        || (name.len() <= 200
            && name
                .bytes()
                .next()
                .is_some_and(|b| b.is_ascii_alphanumeric())
            && name.bytes().all(rest)
            && !name.contains("..")
            && !name.contains("//")
            && !name.ends_with('/')
            && !name.as_bytes().ends_with(b".lock"))
}

/// `rev-parse --verify --quiet <name>^{commit}`.
fn verify_args(name: &str) -> [String; 4] {
    let spec = format!("{name}^{{commit}}");
    [
        "rev-parse".into(),
        "--verify".into(),
        "--quiet".into(),
        spec,
    ]
}

/// The origin URL git printed: one line of at most [`MAX_ORIGIN_BYTES`] printable bytes, else
/// empty. It is only answered, never used as a remote.
fn origin_of(said: &[u8]) -> String {
    let line = said.strip_suffix(b"\n").unwrap_or(said);
    let printable = line.iter().all(|b| (0x20..0x7f).contains(b));
    if line.len() <= MAX_ORIGIN_BYTES && printable {
        String::from_utf8_lossy(line).into_owned()
    } else {
        String::new()
    }
}

/// Whether the grafts file git named (`said`: relative to `repo`, or absolute) may hold grafts.
/// Only a missing file or an empty regular file of the home, reached with no link anywhere in
/// its path, holds none.
fn grafted(t: &Target, repo: &str, said: &[u8]) -> bool {
    let path = std::str::from_utf8(said)
        .ok()
        .and_then(|s| s.strip_suffix('\n'));
    let Some(path) = path.filter(|p| !p.is_empty() && !p.contains('\n')) else {
        return true;
    };
    let full = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("{repo}/{path}")
    };
    let Some(rel) = full.strip_prefix(&format!("{}/", t.home)) else {
        return true;
    };
    match safe_fs::open_read(Path::new(&t.home), rel) {
        Ok(None) => false,
        Ok(Some(o)) => !(o.is_file && o.len == 0),
        Err(_) => true,
    }
}

/// What is left of the time until `until`.
pub(super) fn left(until: Instant) -> Duration {
    until.saturating_duration_since(Instant::now())
}

/// A new lowercase ULID: the time in milliseconds and 80 random bits.
fn new_run_id() -> Result<String, DesktopError> {
    let mut random = [0_u8; 16];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut random[6..]))
        .map_err(|e| DesktopError::Host(HostError(format!("read /dev/urandom: {e}"))))?;
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let ms = u128::from(u64::try_from(ms.as_millis()).unwrap_or(u64::MAX) & 0xffff_ffff_ffff);
    let value = (ms << 80) | u128::from_be_bytes(random);
    let digit = |i: u32| ULID_DIGITS[usize::try_from((value >> (125 - 5 * i)) & 31).unwrap_or(0)];
    Ok((0..26).map(|i| char::from(digit(i))).collect())
}

#[cfg(test)]
#[path = "repo_facts_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "repo_facts_limits_tests.rs"]
mod limits_tests;
