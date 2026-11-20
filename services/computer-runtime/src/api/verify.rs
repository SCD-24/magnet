//! The verify RPCs: `StartVerifyRun`, `GetVerifyRun`, `StopVerifyRun` and `GetRepoFacts`. They
//! run commands in, or read a repository of, a user's VM without an action token, so only the
//! Agent Runtime may call them. The checks here only refuse early: the VM daemon validates again.

use std::collections::HashSet;

use guard_proto::computer::v1::{
    GetRepoFactsRequest, GetRepoFactsResponse, GetVerifyRunRequest, GetVerifyRunResponse,
    StartVerifyRunRequest, StartVerifyRunResponse, StopVerifyRunRequest, StopVerifyRunResponse,
    VerifyRunCheck, VerifyRunResult, VerifyRunSetup, VerifyRunState,
};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use super::auth::{check_agent_runtime, ids, is_ulid};
use super::ComputerService;
use crate::desktop::{
    RepoFacts, RepoFactsRequest, VerifyCheck, VerifyResult, VerifySpec, VerifyState, VerifyStatus,
};

/// How a `repo_path` starts: a path in the agent's home.
const HOME_PREFIX: &str = "~/";
/// Most checks of one run.
const MAX_CHECKS: usize = 16;
/// Longest command, in characters.
const MAX_COMMAND_CHARS: usize = 4096;
/// Longest time limit of a command, in seconds.
const MAX_TIMEOUT_S: u32 = 7200;
/// Longest check id, in bytes.
const MAX_CHECK_ID_BYTES: usize = 32;
/// Longest `report_path`, in bytes.
const MAX_REPORT_PATH_BYTES: usize = 300;
/// Longest `cache_seed`, in characters.
const MAX_CACHE_SEED_CHARS: usize = 128;
/// Most `ancestor_shas` of one request.
const MAX_ANCESTORS: usize = 64;
/// Longest `branch` or `base_ref`, in bytes.
const MAX_REF_BYTES: usize = 200;

/// `INVALID_ARGUMENT` naming `field`, which breaks `rule`.
fn invalid(field: &str, rule: &str) -> Status {
    Status::invalid_argument(format!("{field} {rule}"))
}

/// Whether `sha` is a commit id: 40 or 64 lowercase hex characters.
fn is_commit(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Validates a `run_id`: a ULID.
fn run_id(id: &str) -> Result<(), Status> {
    if !is_ulid(id) {
        return Err(invalid("run_id", "must be a ULID"));
    }
    Ok(())
}

/// Validates a `repo_path`: a `~/` path.
fn repo_path(path: &str) -> Result<(), Status> {
    if !path.starts_with(HOME_PREFIX) {
        return Err(invalid("repo_path", "must start with ~/"));
    }
    Ok(())
}

/// Validates the commit id in `field`: a commit id, or empty when `optional`.
fn commit(field: &str, sha: &str, optional: bool) -> Result<(), Status> {
    if !(is_commit(sha) || optional && sha.is_empty()) {
        return Err(invalid(field, "must be 40 or 64 lowercase hex characters"));
    }
    Ok(())
}

/// Validates the script hash in `field`: empty, or 64 lowercase hex characters.
fn script_hash(field: &str, hash: &str) -> Result<(), Status> {
    if !(hash.is_empty() || hash.len() == 64 && is_commit(hash)) {
        return Err(invalid(
            field,
            "must be empty or 64 lowercase hex characters",
        ));
    }
    Ok(())
}

/// Validates the command of `step` (`setup` or `checks`): 1 to 4096 characters without NUL, with
/// a time limit of 1 to 7200 seconds.
fn command(step: &str, command: &str, timeout_s: u32) -> Result<(), Status> {
    let chars = command.chars().count();
    if !(1..=MAX_COMMAND_CHARS).contains(&chars) || command.contains('\0') {
        let rule = "must be 1 to 4096 characters without NUL";
        return Err(invalid(&format!("{step}.command"), rule));
    }
    if !(1..=MAX_TIMEOUT_S).contains(&timeout_s) {
        return Err(invalid(&format!("{step}.timeout_s"), "must be 1 to 7200"));
    }
    Ok(())
}

/// Validates a check id: `[a-z0-9][a-z0-9_-]{0,31}`, as it is part of a daemon unit name.
fn check_id(id: &str) -> Result<(), Status> {
    let lower = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let rest = |b: u8| lower(b) || matches!(b, b'_' | b'-');
    let first = id.bytes().next().is_some_and(lower);
    if !first || id.len() > MAX_CHECK_ID_BYTES || !id.bytes().all(rest) {
        return Err(invalid("checks.id", "must match [a-z0-9][a-z0-9_-]{0,31}"));
    }
    Ok(())
}

/// Validates a `report_path`: empty, or a path relative to the tree of at most 300 bytes with no
/// `..` segment, no leading `/`, and no NUL, backslash or other control character.
fn report_path(path: &str) -> Result<(), Status> {
    let unfit = |c: char| c.is_control() || c == '\\';
    let fits = path.len() <= MAX_REPORT_PATH_BYTES
        && !path.starts_with('/')
        && !path.chars().any(unfit)
        && !path.split('/').any(|s| s == "..");
    if !path.is_empty() && !fits {
        return Err(invalid(
            "checks.report_path",
            "must be a relative path in the tree",
        ));
    }
    Ok(())
}

/// Validates the checks of a run: 1 to 16, each well formed, with distinct ids.
fn checks(checks: &[VerifyRunCheck]) -> Result<(), Status> {
    if checks.is_empty() || checks.len() > MAX_CHECKS {
        return Err(invalid("checks", "must hold 1 to 16"));
    }
    let mut seen = HashSet::new();
    for check in checks {
        check_id(&check.id)?;
        if !seen.insert(check.id.as_str()) {
            return Err(invalid("checks", "must not repeat an id"));
        }
        command("checks", &check.command, check.timeout_s)?;
        script_hash(
            "checks.expected_script_sha256",
            &check.expected_script_sha256,
        )?;
        report_path(&check.report_path)?;
    }
    Ok(())
}

/// Validates the optional setup of a run.
fn setup(setup: Option<&VerifyRunSetup>) -> Result<(), Status> {
    let Some(setup) = setup else {
        return Ok(());
    };
    command("setup", &setup.command, setup.timeout_s)?;
    script_hash(
        "setup.expected_script_sha256",
        &setup.expected_script_sha256,
    )
}

/// Validates a `cache_seed`: 1 to 128 characters of `[A-Za-z0-9_-]`.
fn cache_seed(seed: &str) -> Result<(), Status> {
    let allowed = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    if seed.is_empty() || seed.len() > MAX_CACHE_SEED_CHARS || !seed.bytes().all(allowed) {
        return Err(invalid(
            "cache_seed",
            "must be 1 to 128 characters of [A-Za-z0-9_-]",
        ));
    }
    Ok(())
}

/// Validates the git ref in `field`: empty, or `[A-Za-z0-9][A-Za-z0-9._/-]{0,199}` with no `..`
/// or `//` and not ending in `/` or `.lock`.
fn git_ref(field: &str, name: &str) -> Result<(), Status> {
    let rest = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-');
    let first = name
        .bytes()
        .next()
        .is_some_and(|b| b.is_ascii_alphanumeric());
    let fits = first
        && name.len() <= MAX_REF_BYTES
        && name.bytes().all(rest)
        && !name.contains("..")
        && !name.contains("//")
        && !name.ends_with('/')
        && !name.as_bytes().ends_with(b".lock");
    if !name.is_empty() && !fits {
        return Err(invalid(field, "must be empty or a well-formed ref name"));
    }
    Ok(())
}

/// Validates every field of a start.
fn start_fields(r: &StartVerifyRunRequest) -> Result<(), Status> {
    ids(&r.user_id, &r.agent_id)?;
    run_id(&r.run_id)?;
    repo_path(&r.repo_path)?;
    commit("commit_sha", &r.commit_sha, false)?;
    setup(r.setup.as_ref())?;
    checks(&r.checks)?;
    cache_seed(&r.cache_seed)
}

/// Validates every field of a repo-facts read.
fn facts_fields(r: &GetRepoFactsRequest) -> Result<(), Status> {
    ids(&r.user_id, &r.agent_id)?;
    repo_path(&r.repo_path)?;
    git_ref("branch", &r.branch)?;
    git_ref("base_ref", &r.base_ref)?;
    commit("base_sha", &r.base_sha, true)?;
    if r.ancestor_shas.len() > MAX_ANCESTORS {
        return Err(invalid("ancestor_shas", "must hold at most 64"));
    }
    r.ancestor_shas
        .iter()
        .try_for_each(|sha| commit("ancestor_shas", sha, false))
}

/// What the driver must start for `r`; the lifecycle sets the cache key.
fn spec_of(r: StartVerifyRunRequest) -> VerifySpec {
    let check = |c: VerifyRunCheck| VerifyCheck {
        id: c.id,
        command: c.command,
        timeout_s: c.timeout_s,
        expected_script_sha256: c.expected_script_sha256,
        report_path: c.report_path,
    };
    let hash = r.setup.as_ref().map(|s| s.expected_script_sha256.clone());
    VerifySpec {
        agent_id: r.agent_id,
        run_id: r.run_id,
        repo_path: r.repo_path,
        commit_sha: r.commit_sha,
        setup: r.setup.map(|s| (s.command, s.timeout_s)),
        expected_script_sha256: hash.unwrap_or_default(),
        resolve_only: r.resolve_only,
        checks: r.checks.into_iter().map(check).collect(),
        cache_key: String::new(),
    }
}

/// The wire form of a run's state.
fn state_of(state: VerifyState) -> VerifyRunState {
    match state {
        VerifyState::Queued => VerifyRunState::Queued,
        VerifyState::Running => VerifyRunState::Running,
        VerifyState::Done => VerifyRunState::Done,
        VerifyState::Lost => VerifyRunState::Lost,
        VerifyState::Unknown => VerifyRunState::Unknown,
    }
}

/// The wire form of how one command ended.
fn result_of(r: VerifyResult) -> VerifyRunResult {
    VerifyRunResult {
        id: r.id,
        exit_code: r.exit_code,
        duration_ms: r.duration_ms,
        output_tail: r.output_tail,
        timed_out: r.timed_out,
        ran: r.ran,
        script_text: r.script_text,
        script_sha256: r.script_sha256,
        script_changed: r.script_changed,
        report: r.report,
        report_truncated: r.report_truncated,
    }
}

/// The wire form of a run's state and results.
fn run_of(s: VerifyStatus) -> GetVerifyRunResponse {
    GetVerifyRunResponse {
        state: state_of(s.state) as i32,
        setup: s.setup.map(result_of),
        results: s.results.into_iter().map(result_of).collect(),
        stopped: s.stopped,
        error: s.error,
    }
}

/// The wire form of a repository's facts.
fn facts_of(f: RepoFacts) -> GetRepoFactsResponse {
    GetRepoFactsResponse {
        head_sha: f.head_sha,
        base_is_ancestor: f.base_is_ancestor,
        remote_base_sha: f.remote_base_sha,
        base_on_remote_base: f.base_on_remote_base,
        changes_base_sha: f.changes_base_sha,
        changes_json: f.changes_json,
        changes_exit: f.changes_exit,
        secrets_json: f.secrets_json,
        secrets_exit: f.secrets_exit,
        origin_url: f.origin_url,
        ancestors: f.ancestors,
    }
}

impl ComputerService {
    /// `StartVerifyRun`.
    pub(super) async fn start_verify_run_of(
        &self,
        request: Request<StartVerifyRunRequest>,
    ) -> Result<Response<StartVerifyRunResponse>, Status> {
        check_agent_runtime(&peer_spiffe_id(&request)?)?;
        let mut r = request.into_inner();
        start_fields(&r)?;
        let (user_id, seed) = (
            std::mem::take(&mut r.user_id),
            std::mem::take(&mut r.cache_seed),
        );
        let state = self.lifecycle.start_verify_run(&user_id, spec_of(r), &seed);
        Ok(Response::new(StartVerifyRunResponse {
            state: state_of(state.await?) as i32,
        }))
    }

    /// `GetVerifyRun`.
    pub(super) async fn get_verify_run_of(
        &self,
        request: Request<GetVerifyRunRequest>,
    ) -> Result<Response<GetVerifyRunResponse>, Status> {
        check_agent_runtime(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        run_id(&r.run_id)?;
        let status = self
            .lifecycle
            .get_verify_run(&r.user_id, &r.agent_id, &r.run_id);
        Ok(Response::new(run_of(status.await?)))
    }

    /// `StopVerifyRun`.
    pub(super) async fn stop_verify_run_of(
        &self,
        request: Request<StopVerifyRunRequest>,
    ) -> Result<Response<StopVerifyRunResponse>, Status> {
        check_agent_runtime(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        run_id(&r.run_id)?;
        let stopped = self
            .lifecycle
            .stop_verify_run(&r.user_id, &r.agent_id, &r.run_id);
        stopped.await?;
        Ok(Response::new(StopVerifyRunResponse {}))
    }

    /// `GetRepoFacts`.
    pub(super) async fn get_repo_facts_of(
        &self,
        request: Request<GetRepoFactsRequest>,
    ) -> Result<Response<GetRepoFactsResponse>, Status> {
        check_agent_runtime(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        facts_fields(&r)?;
        let req = RepoFactsRequest {
            agent_id: r.agent_id,
            repo_path: r.repo_path,
            branch: r.branch,
            base_sha: r.base_sha,
            base_ref: r.base_ref,
            want_changes: r.want_changes,
            want_secrets: r.want_secrets,
            ancestor_shas: r.ancestor_shas,
        };
        let facts = self.lifecycle.repo_facts(&r.user_id, &req);
        Ok(Response::new(facts_of(facts.await?)))
    }
}
