use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{self as pb};

use super::workspace::{bounded, daemon_refusal};
use super::GrpcDesktopDriver;
use crate::driver::{DriverError, VmSpec};

pub const REPO_FACTS_DEADLINE_S: u64 = 270;

const REPO_FACTS_DEADLINE: &str = "vm-daemon: repo facts deadline exceeded";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RepoFactsRequest {
    pub agent_id: String,
    pub repo_path: String,
    pub branch: String,
    pub base_sha: String,
    pub base_ref: String,
    pub want_changes: bool,
    pub want_secrets: bool,
    pub ancestor_shas: Vec<String>,
}

#[derive(Clone, Default, PartialEq, Eq)]
pub struct RepoFacts {
    pub head_sha: String,
    pub base_is_ancestor: bool,
    pub remote_base_sha: String,
    pub base_on_remote_base: bool,
    pub changes_base_sha: String,
    pub changes_json: String,
    pub changes_exit: i32,
    pub secrets_json: String,
    pub secrets_exit: i32,
    pub origin_url: String,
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

#[async_trait]
pub trait RepoFactsDriver: Send + Sync {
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
