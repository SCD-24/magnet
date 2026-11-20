//! The seam for reading facts about a repository in an agent's home: the branch head, how a
//! commit relates to it and to the remote base, the changes of the branch and a secret scan of
//! them. The daemon reads them; no call takes an action token.

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{self as pb};

use super::workspace::{bounded, daemon_refusal};
use super::GrpcDesktopDriver;
use crate::driver::{DriverError, VmSpec};

/// How long one repo-facts call may take, dial included: the daemon reads git state and computes
/// the changes and the secret scan.
pub const REPO_FACTS_DEADLINE_S: u64 = 270;

/// The driver error of a repo-facts call that passed its deadline.
const REPO_FACTS_DEADLINE: &str = "vm-daemon: repo facts deadline exceeded";

/// Which facts to read about a repository, against which commits.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RepoFactsRequest {
    /// The agent whose home holds the repository (ULID).
    pub agent_id: String,
    /// A `~/` path of a git repository in the agent's home.
    pub repo_path: String,
    /// The branch whose head is read.
    pub branch: String,
    /// The commit the other facts are about.
    pub base_sha: String,
    /// The ref the remote base is read from.
    pub base_ref: String,
    /// Whether to compute the changes.
    pub want_changes: bool,
    /// Whether to scan the changes for secrets.
    pub want_secrets: bool,
    /// Commits to test for being ancestors of the head.
    pub ancestor_shas: Vec<String>,
}

/// The facts the daemon read: repository content, so `Debug` prints sizes only.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct RepoFacts {
    /// The head of the branch.
    pub head_sha: String,
    /// Whether the request's `base_sha` is an ancestor of the head.
    pub base_is_ancestor: bool,
    /// The commit the remote base ref points at, as last fetched.
    pub remote_base_sha: String,
    /// Whether `base_sha` is an ancestor of `remote_base_sha`.
    pub base_on_remote_base: bool,
    /// The commit the changes were computed against.
    pub changes_base_sha: String,
    /// The changes of the branch, as JSON; empty unless asked for.
    pub changes_json: String,
    /// The exit code of the changes computation.
    pub changes_exit: i32,
    /// The secret scan of the changes, as JSON; empty unless asked for.
    pub secrets_json: String,
    /// The exit code of the secret scan.
    pub secrets_exit: i32,
    /// The URL of the origin remote.
    pub origin_url: String,
    /// One per requested ancestor commit, in order: whether it is an ancestor of the head.
    pub ancestors: Vec<bool>,
}

impl std::fmt::Debug for RepoFacts {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RepoFacts")
            .field("head_sha", &self.head_sha)
            .field("base_is_ancestor", &self.base_is_ancestor)
            .field("remote_base_sha", &self.remote_base_sha)
            .field("base_on_remote_base", &self.base_on_remote_base)
            .field("changes_base_sha", &self.changes_base_sha)
            .field("changes_bytes", &self.changes_json.len())
            .field("changes_exit", &self.changes_exit)
            .field("secrets_bytes", &self.secrets_json.len())
            .field("secrets_exit", &self.secrets_exit)
            .field("origin_url_bytes", &self.origin_url.len())
            .field("ancestors", &self.ancestors.len())
            .finish()
    }
}

/// Reads facts about a repository in an agent's home.
#[async_trait]
pub trait RepoFactsDriver: Send + Sync {
    /// The facts `req` asks for, read on `vm` within [`REPO_FACTS_DEADLINE_S`]. A daemon refusal
    /// (such as `repo_no_git`) keeps its code and message in the error text.
    async fn repo_facts(
        &self,
        vm: &VmSpec,
        req: &RepoFactsRequest,
    ) -> Result<RepoFacts, DriverError>;
}

fn wire_request(req: &RepoFactsRequest) -> pb::RepoFactsRequest {
    pb::RepoFactsRequest {
        agent_id: req.agent_id.clone(),
        repo_path: req.repo_path.clone(),
        branch: req.branch.clone(),
        base_sha: req.base_sha.clone(),
        base_ref: req.base_ref.clone(),
        want_changes: req.want_changes,
        want_secrets: req.want_secrets,
        ancestor_shas: req.ancestor_shas.clone(),
    }
}

fn facts_of(r: pb::RepoFactsResponse) -> RepoFacts {
    RepoFacts {
        head_sha: r.head_sha,
        base_is_ancestor: r.base_is_ancestor,
        remote_base_sha: r.remote_base_sha,
        base_on_remote_base: r.base_on_remote_base,
        changes_base_sha: r.changes_base_sha,
        changes_json: r.changes_json,
        changes_exit: r.changes_exit,
        secrets_json: r.secrets_json,
        secrets_exit: r.secrets_exit,
        origin_url: r.origin_url,
        ancestors: r.ancestors,
    }
}

#[async_trait]
impl RepoFactsDriver for GrpcDesktopDriver {
    async fn repo_facts(
        &self,
        vm: &VmSpec,
        req: &RepoFactsRequest,
    ) -> Result<RepoFacts, DriverError> {
        let call = async {
            let mut client = self.client(vm).await?;
            let answer = client.repo_facts(wire_request(req)).await;
            answer.map_err(|s| daemon_refusal(&s))
        };
        let answer = bounded(REPO_FACTS_DEADLINE_S, REPO_FACTS_DEADLINE, call).await?;
        Ok(facts_of(answer.into_inner()))
    }
}
