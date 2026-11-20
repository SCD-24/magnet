//! Tests of the checked verify start and the repo-facts call of `GrpcDesktopDriver` against the
//! stub daemon of `dial_tests.rs`, reached over the in-memory pipe of `dial_workspace_tests.rs`.

use super::workspace::piped;
use super::*;
use crate::desktop::{
    RepoFacts, RepoFactsDriver, RepoFactsRequest, VerifyCheck, VerifyDriver, VerifyResult,
    VerifySpec, VerifyState, REPO_FACTS_DEADLINE_S,
};

/// The agent the calls are for.
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
/// The run started.
const RUN: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

impl StubDesktop {
    /// Records the checked start, then answers like any workspace or verify call.
    pub(super) async fn checked_start(
        &self,
        request: Request<pb::StartVerifyRequest>,
    ) -> Result<Response<pb::StartVerifyResponse>, Status> {
        let request = WorkRequest::StartChecked(request.into_inner());
        self.work(request, |w| w.started).await
    }

    /// Records the repo-facts request, then answers like any workspace or verify call.
    pub(super) async fn facts_of(
        &self,
        request: Request<pb::RepoFactsRequest>,
    ) -> Result<Response<pb::RepoFactsResponse>, Status> {
        let request = WorkRequest::RepoFacts(request.into_inner());
        self.work(request, |w| w.facts.clone()).await
    }
}

fn requests(stub: &StubDesktop) -> Vec<WorkRequest> {
    stub.work.lock().unwrap().requests.clone()
}

fn checked_spec() -> VerifySpec {
    VerifySpec {
        agent_id: AGENT.into(),
        run_id: RUN.into(),
        repo_path: "~/repo".into(),
        commit_sha: "abc123".into(),
        setup: Some(("make deps".into(), 120)),
        expected_script_sha256: "setup-hash".into(),
        resolve_only: true,
        checks: vec![VerifyCheck {
            id: "test".into(),
            command: "scripts/test.sh".into(),
            timeout_s: 600,
            expected_script_sha256: "test-hash".into(),
            report_path: "target/report.json".into(),
        }],
        cache_key: "cache-1".into(),
    }
}

fn wire_checked_spec() -> pb::StartVerifyRequest {
    pb::StartVerifyRequest {
        agent_id: AGENT.into(),
        run_id: RUN.into(),
        repo_path: "~/repo".into(),
        commit_sha: "abc123".into(),
        setup: Some(pb::VerifyCommand {
            command: "make deps".into(),
            timeout_s: 120,
            expected_script_sha256: "setup-hash".into(),
        }),
        checks: vec![pb::VerifyCheck {
            id: "test".into(),
            command: "scripts/test.sh".into(),
            timeout_s: 600,
            expected_script_sha256: "test-hash".into(),
            report_path: "target/report.json".into(),
        }],
        cache_key: "cache-1".into(),
        resolve_only: true,
    }
}

#[tokio::test(start_paused = true)]
async fn start_checked_verify_goes_to_the_checked_rpc_with_every_new_field() {
    let (driver, stub) = piped(StubDesktop::default());
    stub.work.lock().unwrap().started.state = pb::VerifyState::Running.into();

    let state = driver.start_checked_verify(&vm(), &checked_spec()).await;

    assert_eq!(state.unwrap(), VerifyState::Running);
    let sent = WorkRequest::StartChecked(wire_checked_spec());
    assert_eq!(requests(&stub), [sent]);
}

#[tokio::test(start_paused = true)]
async fn the_new_result_fields_come_back_for_the_setup_and_each_check() {
    let (driver, stub) = piped(StubDesktop::default());
    let wire = pb::VerifyCheckResult {
        id: "test".into(),
        exit_code: 2,
        script_text: "#!/bin/sh\nexit 2\n".into(),
        script_sha256: "test-hash".into(),
        script_changed: true,
        report: b"{\"ok\":false}".to_vec(),
        report_truncated: true,
        ..Default::default()
    };
    stub.work.lock().unwrap().status = pb::GetVerifyResponse {
        state: pb::VerifyState::Done.into(),
        setup: Some(wire.clone()),
        results: vec![wire],
        ..Default::default()
    };

    let status = driver.get_verify(&vm(), RUN).await.unwrap();

    let expected = VerifyResult {
        id: "test".into(),
        exit_code: 2,
        script_text: "#!/bin/sh\nexit 2\n".into(),
        script_sha256: "test-hash".into(),
        script_changed: true,
        report: b"{\"ok\":false}".to_vec(),
        report_truncated: true,
        ..Default::default()
    };
    assert_eq!(status.setup, Some(expected.clone()));
    assert_eq!(status.results, [expected]);
}

#[tokio::test(start_paused = true)]
async fn an_unimplemented_checked_start_surfaces_its_code_and_message() {
    let (driver, stub) = piped(StubDesktop::default());
    let refusal = (Code::Unimplemented, "start_checked_verify".into());
    stub.work.lock().unwrap().refusal = Some(refusal);

    let err = driver.start_checked_verify(&vm(), &checked_spec()).await;

    let code = Code::Unimplemented;
    let expected = format!("vm-daemon: {code}: start_checked_verify");
    assert_eq!(err.unwrap_err().message(), expected);
}

fn facts_request() -> RepoFactsRequest {
    RepoFactsRequest {
        agent_id: AGENT.into(),
        repo_path: "~/repo".into(),
        branch: "feature".into(),
        base_sha: "abc123".into(),
        base_ref: "origin/main".into(),
        want_changes: true,
        want_secrets: true,
        ancestor_shas: vec!["aaa".into(), "bbb".into()],
    }
}

#[tokio::test(start_paused = true)]
async fn repo_facts_sends_each_field_and_maps_the_answer() {
    let (driver, stub) = piped(StubDesktop::default());
    stub.work.lock().unwrap().facts = pb::RepoFactsResponse {
        head_sha: "head1".into(),
        base_is_ancestor: true,
        remote_base_sha: "remote1".into(),
        base_on_remote_base: true,
        changes_base_sha: "base2".into(),
        changes_json: "{\"files\":[]}".into(),
        changes_exit: 3,
        secrets_json: "[]".into(),
        secrets_exit: 4,
        origin_url: "https://git.example.org/repo.git".into(),
        ancestors: vec![true, false],
    };

    let facts = driver.repo_facts(&vm(), &facts_request()).await.unwrap();

    let expected = RepoFacts {
        head_sha: "head1".into(),
        base_is_ancestor: true,
        remote_base_sha: "remote1".into(),
        base_on_remote_base: true,
        changes_base_sha: "base2".into(),
        changes_json: "{\"files\":[]}".into(),
        changes_exit: 3,
        secrets_json: "[]".into(),
        secrets_exit: 4,
        origin_url: "https://git.example.org/repo.git".into(),
        ancestors: vec![true, false],
    };
    assert_eq!(facts, expected);
    let sent = WorkRequest::RepoFacts(pb::RepoFactsRequest {
        agent_id: AGENT.into(),
        repo_path: "~/repo".into(),
        branch: "feature".into(),
        base_sha: "abc123".into(),
        base_ref: "origin/main".into(),
        want_changes: true,
        want_secrets: true,
        ancestor_shas: vec!["aaa".into(), "bbb".into()],
    });
    assert_eq!(requests(&stub), [sent]);
}

#[tokio::test(start_paused = true)]
async fn a_repo_facts_refusal_keeps_its_message() {
    let (driver, stub) = piped(StubDesktop::default());
    let refusal = (Code::FailedPrecondition, "repo_no_git".into());
    stub.work.lock().unwrap().refusal = Some(refusal);

    let err = driver.repo_facts(&vm(), &facts_request()).await;

    let code = Code::FailedPrecondition;
    let expected = format!("vm-daemon: {code}: repo_no_git");
    assert_eq!(err.unwrap_err().message(), expected);
}

#[tokio::test(start_paused = true)]
async fn a_late_repo_facts_answer_ends_at_its_deadline() {
    let (driver, stub) = piped(StubDesktop::default());
    stub.work.lock().unwrap().stall = true;

    let begun = tokio::time::Instant::now();
    let err = driver.repo_facts(&vm(), &facts_request()).await;

    assert_eq!(
        err.unwrap_err().message(),
        "vm-daemon: repo facts deadline exceeded"
    );
    assert_eq!(begun.elapsed(), Duration::from_secs(REPO_FACTS_DEADLINE_S));
}
