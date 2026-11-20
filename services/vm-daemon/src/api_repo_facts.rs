//! The `RepoFacts` handler: facts about an agent's git repository, read as the agent in it and
//! computed by the verify user on a stage of its own.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::sync::Arc;

use guard_proto::vmdaemon::v1::{RepoFactsRequest, RepoFactsResponse};
use tonic::{Response, Status};

use crate::api_util;
use crate::desktop::{DesktopManager, WorkspaceError};

/// The refusal of a call while another one runs; every other limit is `FAILED_PRECONDITION`.
const REPO_FACTS_BUSY: &str = "repo_facts_busy";

/// Answers the facts `req` asks for about an agent's repository. The call runs on a task of its
/// own: a caller that goes away leaves it to end and remove its stage, holding the daemon's one
/// slot until then.
pub(crate) async fn repo_facts(
    manager: &Arc<DesktopManager>,
    req: RepoFactsRequest,
) -> Result<Response<RepoFactsResponse>, Status> {
    let manager = Arc::clone(manager);
    let call = tokio::spawn(async move { manager.repo_facts(&req).await });
    let done = call.await.map_err(|e| {
        tracing::error!(error = %e, "the repository facts task failed");
        Status::internal("desktop_failed")
    })?;
    Ok(Response::new(done.map_err(|e| status_of(&e))?))
}

/// Maps an error of `RepoFacts` to the `Status` the caller sees: never a `workspace_*` code.
fn status_of(e: &WorkspaceError) -> Status {
    match e {
        WorkspaceError::Invalid(m) => Status::invalid_argument(m.clone()),
        WorkspaceError::GitFailed | WorkspaceError::TargetMissing => {
            Status::failed_precondition("repo_git_failed")
        }
        WorkspaceError::Refused => Status::failed_precondition("repo_refused"),
        WorkspaceError::NoGit => Status::failed_precondition("repo_no_git"),
        WorkspaceError::Limit(code) if *code == REPO_FACTS_BUSY => {
            Status::resource_exhausted(*code)
        }
        WorkspaceError::Limit(code) => Status::failed_precondition(*code),
        WorkspaceError::TimedOut => Status::deadline_exceeded("repo_timed_out"),
        WorkspaceError::Desktop(e) => api_util::status_of(e),
    }
}

#[cfg(test)]
mod tests {
    use tonic::Code;

    use super::*;
    use crate::desktop::DesktopConfig;
    use crate::error::DesktopError;
    use crate::host::FakeHost;

    #[tokio::test]
    async fn a_malformed_request_is_refused_through_the_manager_before_any_command() {
        let host = Arc::new(FakeHost::new());
        let manager = Arc::new(DesktopManager::new(host.clone(), DesktopConfig::default()));
        let status = repo_facts(&manager, RepoFactsRequest::default())
            .await
            .unwrap_err();
        assert_eq!(status.code(), Code::InvalidArgument);
        assert_eq!(host.calls().len(), 0);
    }

    #[test]
    fn each_error_maps_to_a_repo_status() {
        let cases = [
            (
                WorkspaceError::Invalid("bad".into()),
                Code::InvalidArgument,
                "bad",
            ),
            (
                WorkspaceError::GitFailed,
                Code::FailedPrecondition,
                "repo_git_failed",
            ),
            (
                WorkspaceError::TargetMissing,
                Code::FailedPrecondition,
                "repo_git_failed",
            ),
            (
                WorkspaceError::Refused,
                Code::FailedPrecondition,
                "repo_refused",
            ),
            (
                WorkspaceError::NoGit,
                Code::FailedPrecondition,
                "repo_no_git",
            ),
            (
                WorkspaceError::Limit("repo_grafts"),
                Code::FailedPrecondition,
                "repo_grafts",
            ),
            (
                WorkspaceError::Limit("repo_too_large"),
                Code::FailedPrecondition,
                "repo_too_large",
            ),
            (
                WorkspaceError::Limit("repo_facts_busy"),
                Code::ResourceExhausted,
                "repo_facts_busy",
            ),
            (
                WorkspaceError::TimedOut,
                Code::DeadlineExceeded,
                "repo_timed_out",
            ),
            (
                WorkspaceError::Desktop(DesktopError::Policy("x".into())),
                Code::Internal,
                "desktop_failed",
            ),
        ];
        for (error, code, message) in cases {
            let status = status_of(&error);
            let got = (status.code(), status.message());
            assert_eq!(got, (code, message), "{error:?}");
        }
    }
}
