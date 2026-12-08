//! `CheckDevEgress` and `CheckPush`: the egress proxy's two questions about an agent whose
//! require-gate setting is on, and `CheckSystemDevEgress`, the first question for a system caller
//! of a user who has it on or any of whose agents has, or of a user not known. All are for the
//! egress proxy's workload only.
//!
//! Every fact is required: a failed read of the dev settings, the plans or the registry's code
//! hosts answers `UNAVAILABLE` (`dev_gate_unavailable`), never "not gated" or "no host". A skip-all,
//! an agent override, an allowlist row or the user's input lock never lifts a dev mode: none of
//! them is read here. A force push cannot be told from a fast-forward and is not detected.

use std::net::IpAddr;
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::{Duration, Instant};

use guard_proto::guard::v1::{
    CheckDevEgressRequest, CheckDevEgressResponse, CheckPushRequest, CheckPushResponse,
    CheckSystemDevEgressRequest, CodeHost, DevEgressMode, GetAgentPrincipalRequest, RefUpdate,
};
use tonic::Status;

use super::check_egress::principal_status;
use super::convert::{is_ulid, is_user_id};
use super::Deps;
use crate::clients::ToolRisk;
use crate::eval::pr::PushPlan;

/// Refusal: no live plan of the agent on the pushed repository.
pub const PUSH_NO_PLAN: &str = "push_no_plan";
/// Refusal: the ref is not the branch of a live plan of the agent.
pub const PUSH_REF_NOT_ALLOWED: &str = "push_ref_not_allowed";
/// Refusal: the ref is the base branch of a plan on the repository.
pub const PUSH_BASE_BRANCH: &str = "push_base_branch";
/// Refusal: the update deletes the ref.
pub const PUSH_REF_DELETE: &str = "push_ref_delete";
/// Refusal: a `ready_to_ship` plan's branch is set to a commit other than its gate's.
pub const PUSH_NOT_GATE_COMMIT: &str = "push_not_gate_commit";
/// How long the registry's code hosts are used without asking again.
const CODE_HOST_TTL: Duration = Duration::from_secs(300);
/// Most ref updates in one push.
const MAX_UPDATES: usize = 100;
/// Longest ref name.
const MAX_REF_CHARS: usize = 300;
/// Longest request path.
const MAX_PATH_CHARS: usize = 1024;
/// Longest host name.
const MAX_HOST_CHARS: usize = 255;
/// Plan statuses whose branch the plan's agent may push.
const LIVE: [&str; 4] = ["open", "paused", "needs_user", "ready_to_ship"];
/// The status whose branch takes only the gate's commit.
const READY_TO_SHIP: &str = "ready_to_ship";
/// Prefix of a branch ref.
const HEADS: &str = "refs/heads/";
/// Suffix of a push's request path.
const RECEIVE_PACK: &str = "/git-receive-pack";

/// The registry's code hosts as last read by one registry client.
struct Cached {
    /// The client they were read from; held weakly so its address cannot be reused meanwhile.
    registry: Weak<dyn ToolRisk>,
    /// When they were read.
    at: Instant,
    /// The code hosts.
    hosts: Arc<Vec<CodeHost>>,
}

/// The last code hosts read, one entry per live registry client.
static CODE_HOSTS: Mutex<Vec<Cached>> = Mutex::new(Vec::new());

/// The fail-closed answer for a fact that could not be read; the cause is logged.
fn unavailable(e: &dyn std::fmt::Display) -> Status {
    tracing::error!(error = %e, "dev egress fact unreadable");
    Status::unavailable("dev_gate_unavailable")
}

/// The cached code hosts of `registry`; only ones younger than the TTL when `fresh`.
fn cached(registry: &Arc<dyn ToolRisk>, fresh: bool) -> Option<Arc<Vec<CodeHost>>> {
    let mut all = CODE_HOSTS.lock().unwrap_or_else(PoisonError::into_inner);
    all.retain(|c| c.registry.strong_count() > 0);
    let me = Arc::downgrade(registry);
    let hit = all.iter().find(|c| c.registry.ptr_eq(&me));
    hit.filter(|c| !fresh || c.at.elapsed() < CODE_HOST_TTL)
        .map(|c| c.hosts.clone())
}

/// Remembers `hosts` as `registry`'s code hosts.
fn remember(registry: &Arc<dyn ToolRisk>, hosts: Arc<Vec<CodeHost>>) {
    let mut all = CODE_HOSTS.lock().unwrap_or_else(PoisonError::into_inner);
    let me = Arc::downgrade(registry);
    all.retain(|c| c.registry.strong_count() > 0 && !c.registry.ptr_eq(&me));
    let at = Instant::now();
    all.push(Cached {
        registry: me,
        at,
        hosts,
    });
}

/// The registry's code hosts, cached five minutes. A failed call answers the last value read, and
/// without one fails closed.
async fn code_hosts(d: &Deps) -> Result<Arc<Vec<CodeHost>>, Status> {
    if let Some(hosts) = cached(&d.tool_risk, true) {
        return Ok(hosts);
    }
    match d.tool_risk.list_code_hosts().await {
        Ok(hosts) => {
            let hosts = Arc::new(hosts);
            remember(&d.tool_risk, hosts.clone());
            Ok(hosts)
        }
        Err(e) => cached(&d.tool_risk, false).ok_or_else(|| unavailable(&e)),
    }
}

/// `host` without its port, lower-cased, one trailing dot dropped. A bracketed or multi-colon
/// host keeps its colons.
fn bare_host(host: &str) -> String {
    let host = match host.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or(rest),
        None if host.matches(':').count() == 1 => host.split(':').next().unwrap_or(host),
        None => host,
    };
    let host = host.to_lowercase();
    host.strip_suffix('.').unwrap_or(&host).to_string()
}

/// Whether `raw` names an IP address: bracketed, an IPv4 or IPv6 literal, or a name whose last
/// label is a number (no top-level domain is), which resolvers may read as an IPv4 address.
fn ip_literal(raw: &str) -> bool {
    let host = bare_host(raw);
    let address = host.split('%').next().unwrap_or(&host);
    let last = host.rsplit('.').next().unwrap_or(&host);
    let numeric = !last.is_empty() && last.bytes().all(|b| b.is_ascii_digit());
    let hex = last.starts_with("0x") && last.len() > 2;
    raw.starts_with('[')
        || host.contains(':')
        || address.parse::<IpAddr>().is_ok()
        || numeric
        || hex
}

/// Whether `names` lists `host`.
fn listed(names: &[String], host: &str) -> bool {
    names.iter().any(|n| bare_host(n) == host)
}

/// Refuses ids that are not ULIDs.
fn ids_ok(user_id: &str, agent_id: &str) -> Result<(), Status> {
    if !is_user_id(user_id) {
        return Err(Status::invalid_argument("user_id_must_be_ulid"));
    }
    if !is_ulid(agent_id) {
        return Err(Status::invalid_argument("agent_id_must_be_ulid"));
    }
    Ok(())
}

/// The id checks of a proxy request, then the agent's ownership.
async fn owned(d: &Deps, user_id: &str, agent_id: &str) -> Result<(), Status> {
    ids_ok(user_id, agent_id)?;
    let lookup = GetAgentPrincipalRequest {
        user_id: user_id.to_string(),
        agent_id: agent_id.to_string(),
    };
    let found = d.principals.get_agent_principal(lookup).await;
    found.map(|_| ()).map_err(|e| principal_status(&e))
}

/// Whether the agent's require-gate setting is on.
async fn gated(d: &Deps, user_id: &str, agent_id: &str) -> Result<bool, Status> {
    let gate = d.store.dev_agent_gate(user_id, agent_id).await;
    gate.map(|g| g.require_gate).map_err(|e| unavailable(&e))
}

/// The mode of a connection of a gated agent to the request's host.
async fn gated_mode(d: &Deps, req: &CheckDevEgressRequest) -> Result<DevEgressMode, Status> {
    if ip_literal(&req.host) {
        return Ok(DevEgressMode::Refuse);
    }
    host_mode(d, &req.user_id, &req.agent_id, &req.host).await
}

/// The mode the registry's code hosts give `host`: a listed API host is `API_READ_ONLY`, a listed
/// git host `GIT_PUSH_RULE`; `None` when no code host lists it.
async fn code_host_mode(d: &Deps, host: &str) -> Result<Option<DevEgressMode>, Status> {
    let hosts = code_hosts(d).await?;
    if hosts.iter().any(|c| listed(&c.api_hosts, host)) {
        return Ok(Some(DevEgressMode::ApiReadOnly));
    }
    if hosts.iter().any(|c| listed(&c.git_hosts, host)) {
        return Ok(Some(DevEgressMode::GitPushRule));
    }
    Ok(None)
}

/// The mode of `raw` for a gated caller of the user: by the code hosts, then the hosts of every
/// plan of the user (`policy.dev_plan_hosts` reads the plans of every agent, whichever is named).
async fn host_mode(
    d: &Deps,
    user_id: &str,
    agent_id: &str,
    raw: &str,
) -> Result<DevEgressMode, Status> {
    let host = bare_host(raw);
    if let Some(mode) = code_host_mode(d, &host).await? {
        return Ok(mode);
    }
    let plan_hosts = d.store.dev_plan_hosts(user_id, agent_id).await;
    let plan_hosts = plan_hosts.map_err(|e| unavailable(&e))?;
    Ok(if plan_hosts.contains(&host) {
        DevEgressMode::GitPushRule
    } else {
        DevEgressMode::None
    })
}

/// Answers the development rule for one connection of the agent.
pub async fn check_dev_egress(
    d: &Deps,
    req: CheckDevEgressRequest,
) -> Result<CheckDevEgressResponse, Status> {
    owned(d, &req.user_id, &req.agent_id).await?;
    let mode = if gated(d, &req.user_id, &req.agent_id).await? {
        gated_mode(d, &req).await?
    } else {
        DevEgressMode::None
    };
    let name = mode.as_str_name();
    tracing::info!(event = "dev_egress", agent_id = %req.agent_id, mode = name, "dev egress mode");
    Ok(CheckDevEgressResponse { mode: mode as i32 })
}

/// The mode of a connection of a system caller whose user counts as gated: an IP literal is
/// refused; an empty `user_id` (user unknown) gets the code hosts' modes alone, since plans need
/// a user; a user gets the host's mode as a gated agent of the user does.
async fn system_gated_mode(d: &Deps, user_id: &str, raw: &str) -> Result<DevEgressMode, Status> {
    if ip_literal(raw) {
        return Ok(DevEgressMode::Refuse);
    }
    if user_id.is_empty() {
        let mode = code_host_mode(d, &bare_host(raw)).await?;
        return Ok(mode.unwrap_or(DevEgressMode::None));
    }
    host_mode(d, user_id, "", raw).await
}

/// Answers the development rule for one connection of a system caller in a VM of the user: none
/// while neither the user nor any agent of the user is gated, else as [`system_gated_mode`]. An
/// empty user id (a VM whose owner is not known) always counts as gated.
pub async fn check_system_dev_egress(
    d: &Deps,
    req: CheckSystemDevEgressRequest,
) -> Result<CheckDevEgressResponse, Status> {
    let gated = if req.user_id.is_empty() {
        true
    } else if is_user_id(&req.user_id) {
        let any = d.store.dev_any_gate(&req.user_id).await;
        any.map_err(|e| unavailable(&e))?
    } else {
        return Err(Status::invalid_argument("user_id_must_be_ulid"));
    };
    let mode = if gated {
        system_gated_mode(d, &req.user_id, &req.host).await?
    } else {
        DevEgressMode::None
    };
    let name = mode.as_str_name();
    tracing::info!(
        event = "dev_egress",
        system = true,
        mode = name,
        "dev egress mode"
    );
    Ok(CheckDevEgressResponse { mode: mode as i32 })
}

/// Whether `s` holds no control character.
fn printable(s: &str) -> bool {
    !s.chars().any(char::is_control)
}

/// Whether `sha` is a commit name: 40 or 64 lowercase hex characters.
fn sha_ok(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Whether one ref update is well formed.
fn update_ok(u: &RefUpdate) -> bool {
    let chars = u.r#ref.chars().count();
    let ref_ok = (1..=MAX_REF_CHARS).contains(&chars) && u.r#ref.starts_with("refs/");
    ref_ok && printable(&u.r#ref) && sha_ok(&u.old_sha) && sha_ok(&u.new_sha)
}

/// Refuses a malformed push with `INVALID_ARGUMENT`.
fn validate_push(req: &CheckPushRequest) -> Result<(), Status> {
    let host_chars = req.host.chars().count();
    if !(1..=MAX_HOST_CHARS).contains(&host_chars) || !printable(&req.host) {
        return Err(Status::invalid_argument("host_invalid"));
    }
    if req.path.chars().count() > MAX_PATH_CHARS || !printable(&req.path) {
        return Err(Status::invalid_argument("path_invalid"));
    }
    if req.updates.is_empty() || req.updates.len() > MAX_UPDATES {
        return Err(Status::invalid_argument("updates_invalid"));
    }
    if !req.updates.iter().all(update_ok) {
        return Err(Status::invalid_argument("ref_update_invalid"));
    }
    Ok(())
}

/// The repository key of a push: the host and the path without a trailing `/git-receive-pack`
/// and one trailing `.git`, leading slashes dropped.
fn push_key(host: &str, path: &str) -> String {
    let path = path.strip_suffix(RECEIVE_PACK).unwrap_or(path);
    let path = path.strip_suffix(".git").unwrap_or(path);
    format!("{host}/{}", path.trim_start_matches('/'))
}

/// Whether the code host serving `host` folds the case of repository names.
fn folds_case(hosts: &[CodeHost], host: &str) -> bool {
    let serves = |c: &&CodeHost| {
        bare_host(&c.web_host) == host || listed(&c.git_hosts, host) || listed(&c.api_hosts, host)
    };
    hosts.iter().find(serves).is_some_and(|c| c.fold_case)
}

/// Whether two repository keys name the same repository.
fn same_key(a: &str, b: &str, fold_case: bool) -> bool {
    a == b || (fold_case && a.to_lowercase() == b.to_lowercase())
}

/// A base ref as a branch name: one leading `refs/heads/`, then one leading `origin/`, dropped.
fn base_branch(base_ref: &str) -> &str {
    let b = base_ref.strip_prefix(HEADS).unwrap_or(base_ref);
    b.strip_prefix("origin/").unwrap_or(b)
}

/// The branch name `r` sets, when it is a non-empty `refs/heads/` ref.
fn ref_branch(r: &str) -> Option<&str> {
    r.strip_prefix(HEADS).filter(|b| !b.is_empty())
}

/// Why one update is refused; `None` when it may be pushed. `plans` are the user's plans on the
/// pushed repository.
fn refusal(u: &RefUpdate, plans: &[&PushPlan], agent_id: &str) -> Option<&'static str> {
    if u.new_sha.bytes().all(|b| b == b'0') {
        return Some(PUSH_REF_DELETE);
    }
    let branch = ref_branch(&u.r#ref);
    let is_base =
        |p: &PushPlan| branch.is_some() && p.base_ref.as_deref().map(base_branch) == branch;
    if plans.iter().any(|p| is_base(p)) {
        return Some(PUSH_BASE_BRANCH);
    }
    let live = |p: &PushPlan| p.plan_agent_id == agent_id && LIVE.contains(&p.status.as_str());
    let mine: Vec<&PushPlan> = plans.iter().copied().filter(|p| live(p)).collect();
    if mine.is_empty() {
        return Some(PUSH_NO_PLAN);
    }
    let own = |p: &&PushPlan| branch.is_some() && p.branch.as_deref() == branch;
    let Some(plan) = mine.into_iter().find(own) else {
        return Some(PUSH_REF_NOT_ALLOWED);
    };
    let off_gate = plan.gate_commit.as_deref() != Some(u.new_sha.as_str());
    (plan.status == READY_TO_SHIP && off_gate).then_some(PUSH_NOT_GATE_COMMIT)
}

/// Stores one observed push per update of an allowed push under the repository key of the agent's
/// plan, which every update matched.
async fn record_push(
    d: &Deps,
    req: &CheckPushRequest,
    plans: &[&PushPlan],
    key: &str,
) -> Result<(), Status> {
    let mine = plans.iter().find(|p| p.plan_agent_id == req.agent_id);
    let stored = mine.map_or(key, |p| p.repo_key.as_str());
    let (store, user, agent) = (&d.store, &req.user_id, &req.agent_id);
    let insert = store.insert_observed_pushes(user, agent, stored, &req.updates);
    insert.await.map_err(|e| unavailable(&e))
}

/// Judges every update of a gated agent's push; stores the observed pushes before an allow.
async fn judge_push(d: &Deps, req: &CheckPushRequest) -> Result<Option<&'static str>, Status> {
    let host = bare_host(&req.host);
    let key = push_key(&host, &req.path);
    let fold = folds_case(&code_hosts(d).await?, &host);
    let read = d.store.dev_push_plans(&req.user_id, &req.agent_id, &host);
    let all = read.await.map_err(|e| unavailable(&e))?;
    let plans: Vec<&PushPlan> = all
        .iter()
        .filter(|p| same_key(&p.repo_key, &key, fold))
        .collect();
    let refuse = |u| refusal(u, &plans, &req.agent_id);
    let refused = req.updates.iter().find_map(refuse);
    if refused.is_none() {
        record_push(d, req, &plans, &key).await?;
    }
    Ok(refused)
}

/// Judges one push. An agent that is not gated is allowed; a gated agent's push is allowed only
/// when every update passes, and then its observed pushes are stored before the answer.
pub async fn check_push(d: &Deps, req: CheckPushRequest) -> Result<CheckPushResponse, Status> {
    ids_ok(&req.user_id, &req.agent_id)?;
    validate_push(&req)?;
    owned(d, &req.user_id, &req.agent_id).await?;
    let refused = if gated(d, &req.user_id, &req.agent_id).await? {
        judge_push(d, &req).await?
    } else {
        None
    };
    let reason = refused.unwrap_or_default();
    let (agent, n) = (&req.agent_id, req.updates.len());
    let allowed = refused.is_none();
    tracing::info!(event = "dev_push", agent_id = %agent, allowed, reason, updates = n, "push");
    Ok(CheckPushResponse {
        allowed,
        reason: reason.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_drop_their_port_case_and_one_trailing_dot() {
        assert_eq!(bare_host("Git.Example.org.:8443"), "git.example.org");
        assert_eq!(bare_host("example.org"), "example.org");
        assert_eq!(bare_host("[::1]:443"), "::1");
    }

    #[test]
    fn ip_literals_are_told_from_names() {
        let ips = [
            "127.0.0.1",
            "[::1]",
            "::1",
            "[fe80::1%25eth0]:22",
            "10.0.0.1:443",
        ];
        for ip in ips.into_iter().chain(["127.1", "0x7f000001"]) {
            assert!(ip_literal(ip), "{ip}");
        }
        for name in ["example.org", "git.example.org.", "a1.example.org:22"] {
            assert!(!ip_literal(name), "{name}");
        }
    }

    #[test]
    fn the_push_key_drops_the_receive_pack_suffix_one_git_and_leading_slashes() {
        let key = push_key("git.example.org", "//team/app.git/git-receive-pack");
        assert_eq!(key, "git.example.org/team/app");
        assert_eq!(push_key("h", "/a/b.git.git"), "h/a/b.git");
    }

    #[test]
    fn base_refs_drop_one_heads_then_one_origin_prefix() {
        assert_eq!(base_branch("refs/heads/origin/main"), "main");
        assert_eq!(base_branch("origin/origin/main"), "origin/main");
        assert_eq!(base_branch("main"), "main");
    }
}
