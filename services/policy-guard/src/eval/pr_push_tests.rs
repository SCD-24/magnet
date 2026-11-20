//! The pull-request rule's observed-push clause: a required, passed gate also needs its commit
//! seen pushed to the plan's branch.

use super::pr::{
    gate_rule, BranchGate, DevCall, PrRole, REASON_GATE_NOT_PASSED, REASON_GATE_PUSH_MISSING,
    STAGE_PR,
};
use super::Decision;

/// An opened pull request with a readable repository and branch.
fn open() -> DevCall {
    DevCall {
        role: PrRole::OpenPr,
        repo_key: Some("code.example.org/team/app".into()),
        branch: Some("feature-x".into()),
    }
}

/// A gate in `state` of a plan on the branch, required when `required`.
fn gate(required: bool, state: &str) -> BranchGate {
    BranchGate {
        required,
        plan_id: Some("01HZX0000000000000000000PA".into()),
        gate_state: Some(state.into()),
        gate_commit: Some("a".repeat(40)),
        ..BranchGate::default()
    }
}

#[test]
fn a_required_passed_gate_without_an_observed_push_blocks_and_with_one_does_not() {
    let missing = Some(Decision::block(STAGE_PR, REASON_GATE_PUSH_MISSING));
    assert_eq!(gate_rule(&open(), &gate(true, "passed"), false), missing);
    assert_eq!(gate_rule(&open(), &gate(true, "passed"), true), None);
}

#[test]
fn a_gate_that_is_not_required_never_needs_a_push() {
    for state in ["passed", "failed"] {
        for pushed in [false, true] {
            assert_eq!(gate_rule(&open(), &gate(false, state), pushed), None);
        }
    }
}

#[test]
fn a_gate_that_has_not_passed_keeps_its_own_reason_whatever_was_pushed() {
    let not_passed = Some(Decision::block(STAGE_PR, REASON_GATE_NOT_PASSED));
    for pushed in [false, true] {
        assert_eq!(gate_rule(&open(), &gate(true, "stale"), pushed), not_passed);
    }
}

#[test]
fn a_merge_is_never_blocked_by_the_clause_here() {
    let merge = DevCall {
        role: PrRole::MergePr,
        ..open()
    };
    assert_eq!(gate_rule(&merge, &gate(true, "passed"), false), None);
}
