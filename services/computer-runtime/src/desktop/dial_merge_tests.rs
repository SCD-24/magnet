//! Tests of the merge call of `GrpcDesktopDriver` against the stub daemon of `dial_tests.rs`,
//! reached over the in-memory pipe of `dial_workspace_tests.rs` so tokio time can be paused.

use guard_proto::vmdaemon::v1::{MergeOutcome as WireOutcome, MergeTarget as WireTarget};

use super::workspace::piped;
use super::*;
use crate::desktop::{
    MergeBranch, MergeOutcome, MergeRequest, MergeTarget, MergedWorkspace, MergedWorkspaces,
    WorkspaceDriver, MERGE_WORKSPACES_DEADLINE_S,
};

/// The agent the merges are for.
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
/// The first sub-agent merged.
const FIRST: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
/// The second sub-agent merged.
const SECOND: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAZ";

fn merge_request() -> MergeRequest {
    MergeRequest {
        agent_id: AGENT.into(),
        repo_path: "~/repo".into(),
        target_branch: "main".into(),
        branches: vec![
            MergeBranch {
                sub_agent_id: FIRST.into(),
                head_sha: "abc123".into(),
            },
            MergeBranch {
                sub_agent_id: SECOND.into(),
                head_sha: String::new(),
            },
        ],
        request_id: "req-1".into(),
    }
}

/// One wire result for `sub_agent_id` with `outcome`.
fn wire_result(sub_agent_id: &str, outcome: i32) -> pb::MergeResult {
    pb::MergeResult {
        sub_agent_id: sub_agent_id.into(),
        outcome,
        conflict_files: Vec::new(),
        conflict_files_truncated: false,
    }
}

/// A wire answer with `target` and `results`.
fn wire_merged(target: i32, results: Vec<pb::MergeResult>) -> pb::MergeWorkspacesResponse {
    pb::MergeWorkspacesResponse {
        target,
        head_sha: "def456".into(),
        results,
    }
}

#[tokio::test(start_paused = true)]
async fn merge_sends_each_field_and_branch_in_order_and_maps_the_answer() {
    let (driver, stub) = piped(StubDesktop::default());
    let conflict = pb::MergeResult {
        conflict_files: vec!["src/a.rs".into(), "src/b.rs".into()],
        conflict_files_truncated: true,
        ..wire_result(SECOND, WireOutcome::Conflict.into())
    };
    let results = vec![wire_result(FIRST, WireOutcome::Merged.into()), conflict];
    stub.work.lock().unwrap().merged = Some(wire_merged(WireTarget::Updated.into(), results));

    let merged = driver.merge_workspaces(&vm(), &merge_request()).await;

    let expected = MergedWorkspaces {
        target: MergeTarget::Updated,
        head_sha: "def456".into(),
        results: vec![
            MergedWorkspace {
                sub_agent_id: FIRST.into(),
                outcome: MergeOutcome::Merged,
                conflict_files: Vec::new(),
                truncated: false,
            },
            MergedWorkspace {
                sub_agent_id: SECOND.into(),
                outcome: MergeOutcome::Conflict,
                conflict_files: vec!["src/a.rs".into(), "src/b.rs".into()],
                truncated: true,
            },
        ],
    };
    assert_eq!(merged.unwrap(), expected);
    let branch = |sub_agent_id: &str, head_sha: &str| pb::MergeBranch {
        sub_agent_id: sub_agent_id.into(),
        head_sha: head_sha.into(),
    };
    let sent = pb::MergeWorkspacesRequest {
        agent_id: AGENT.into(),
        repo_path: "~/repo".into(),
        target_branch: "main".into(),
        branches: vec![branch(FIRST, "abc123"), branch(SECOND, "")],
        request_id: "req-1".into(),
    };
    let requests = stub.work.lock().unwrap().requests.clone();
    assert_eq!(requests, [WorkRequest::Merge(sent)]);
}

#[tokio::test(start_paused = true)]
async fn every_target_and_outcome_maps() {
    let (driver, stub) = piped(StubDesktop::default());
    let outcomes = [
        (WireOutcome::Merged, MergeOutcome::Merged),
        (WireOutcome::Conflict, MergeOutcome::Conflict),
        (WireOutcome::Uncommitted, MergeOutcome::Uncommitted),
        (WireOutcome::Missing, MergeOutcome::Missing),
        (WireOutcome::Failed, MergeOutcome::Failed),
        (WireOutcome::Skipped, MergeOutcome::Skipped),
    ];
    let results = outcomes.map(|(wire, _)| wire_result(FIRST, wire.into()));
    for (wire, target) in [
        (WireTarget::Updated, MergeTarget::Updated),
        (WireTarget::Unchanged, MergeTarget::Unchanged),
        (WireTarget::Busy, MergeTarget::Busy),
    ] {
        let answer = wire_merged(wire.into(), results.to_vec());
        stub.work.lock().unwrap().merged = Some(answer);

        let merged = driver.merge_workspaces(&vm(), &merge_request()).await;

        let merged = merged.unwrap();
        assert_eq!(merged.target, target, "{wire:?}");
        let got: Vec<_> = merged.results.iter().map(|r| r.outcome).collect();
        assert_eq!(got, outcomes.map(|(_, outcome)| outcome));
    }
}

#[tokio::test(start_paused = true)]
async fn an_unspecified_or_unknown_value_is_an_error() {
    let (driver, stub) = piped(StubDesktop::default());
    let merged = |w: i32| wire_merged(w, vec![wire_result(FIRST, WireOutcome::Merged.into())]);
    let unspecified_outcome = vec![wire_result(FIRST, WireOutcome::Unspecified.into())];
    for (answer, error) in [
        (
            wire_merged(WireTarget::Updated.into(), unspecified_outcome),
            "vm-daemon: unknown merge outcome 0",
        ),
        (
            wire_merged(WireTarget::Updated.into(), vec![wire_result(FIRST, 99)]),
            "vm-daemon: unknown merge outcome 99",
        ),
        (
            merged(WireTarget::Unspecified.into()),
            "vm-daemon: unknown merge target 0",
        ),
        (merged(99), "vm-daemon: unknown merge target 99"),
    ] {
        stub.work.lock().unwrap().merged = Some(answer);

        let err = driver.merge_workspaces(&vm(), &merge_request()).await;

        assert_eq!(err.unwrap_err().message(), error);
    }
}

#[tokio::test(start_paused = true)]
async fn a_daemon_refusal_surfaces_its_code_and_message() {
    let (driver, stub) = piped(StubDesktop::default());
    let refusal = (Code::FailedPrecondition, "workspace_target_missing".into());
    stub.work.lock().unwrap().refusal = Some(refusal);

    let err = driver.merge_workspaces(&vm(), &merge_request()).await;

    let code = Code::FailedPrecondition;
    let expected = format!("vm-daemon: {code}: workspace_target_missing");
    assert_eq!(err.unwrap_err().message(), expected);
}

#[tokio::test(start_paused = true)]
async fn a_stalled_merge_ends_at_its_deadline() {
    let (driver, stub) = piped(StubDesktop::default());
    stub.work.lock().unwrap().stall = true;

    let begun = tokio::time::Instant::now();
    let err = driver.merge_workspaces(&vm(), &merge_request()).await;

    assert_eq!(
        err.unwrap_err().message(),
        "vm-daemon: workspace deadline exceeded"
    );
    assert_eq!(
        begun.elapsed(),
        Duration::from_secs(MERGE_WORKSPACES_DEADLINE_S)
    );
}
