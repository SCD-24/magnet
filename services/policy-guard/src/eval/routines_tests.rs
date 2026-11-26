//! Evaluation tests for the worker-executed `routines@` tool on `internal:routines`.

use serde_json::json;

use super::*;

const ROUTINES_DEST: &str = "internal:routines";

/// A routines action; `destination` and `domains` default to the legitimate pairing.
struct RoutinesCase {
    tool_ref: &'static str,
    destination: &'static str,
    domains: Vec<String>,
    risk: RiskClass,
    taint: Vec<String>,
    unattended: bool,
    approved: bool,
    mode: AgentMode,
}

impl RoutinesCase {
    fn new(tool_ref: &'static str, risk: RiskClass) -> Self {
        Self {
            tool_ref,
            destination: ROUTINES_DEST,
            domains: vec![ROUTINES_DEST.to_string()],
            risk,
            taint: vec![],
            unattended: false,
            approved: false,
            mode: AgentMode::Normal,
        }
    }

    fn eval(&self, judge: JudgeResult) -> Decision {
        let args = json!({});
        let g = Grant {
            mode: GrantMode::Allow,
            limits: serde_json::Value::Null,
            actions: Some([crate::eval::every_test_actions(), routine_actions()].concat()),
        };
        let ctx = EvalCtx {
            agent_id: "AGENT",
            tool_ref: self.tool_ref,
            destination: self.destination,
            host: None,
            arguments: &args,
            taint: &self.taint,
            justification: "",
            mode: self.mode,
            risk: self.risk,
            allowed_domains: &self.domains,
            credential_handle: "",
            destination_arg: "",
            grant: Some(&g),
            rules: &[],
            approved: self.approved,
            control_held_by_user: false,
            unattended: self.unattended,
            restart: None,
        };
        evaluate(&ctx, judge)
    }
}

/// The routines tool's actions the shared test grant does not list.
fn routine_actions() -> Vec<String> {
    ["update", "pause", "resume"].map(str::to_string).to_vec()
}

#[test]
fn routines_tools_are_worker_executed_but_not_runtime_executed() {
    assert!(is_worker_executed("routines@1:create"));
    assert!(!is_worker_executed("files@1:write"));
    assert!(!is_runtime_executed("routines@1:create"));
}

#[test]
fn a_granted_create_is_allowed_after_the_judge() {
    let c = RoutinesCase::new("routines@1:create", RiskClass::WriteReversible);
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
    let d = c.eval(JudgeResult::Ask);
    assert_eq!((d.outcome, d.stage.as_str()), (Outcome::Ask, "judge"));
}

#[test]
fn a_tainted_create_asks() {
    let mut c = RoutinesCase::new("routines@1:create", RiskClass::WriteReversible);
    c.taint = vec!["web".to_string()];
    let d = c.eval(JudgeResult::Allow);
    assert_eq!((d.outcome, d.stage.as_str()), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn an_unattended_delete_is_blocked() {
    let mut c = RoutinesCase::new("routines@1:delete", RiskClass::WriteIrreversible);
    c.unattended = true;
    let d = c.eval(JudgeResult::Allow);
    assert_eq!(d.outcome, Outcome::Block);
    assert_eq!(d.reason, "unattended_high_risk");
}

#[test]
fn a_wrong_prefix_or_destination_is_invalid() {
    let mut wrong_tool = RoutinesCase::new("other@1:create", RiskClass::WriteReversible);
    let mut wrong_dest = RoutinesCase::new("routines@1:create", RiskClass::WriteReversible);
    wrong_dest.destination = "internal:files";
    wrong_dest.domains = vec!["internal:files".to_string()];
    let mut files_on_routines = RoutinesCase::new("files@1:write", RiskClass::WriteReversible);
    wrong_tool.destination = ROUTINES_DEST;
    files_on_routines.destination = ROUTINES_DEST;
    for c in [wrong_tool, wrong_dest, files_on_routines] {
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(d.outcome, Outcome::Block, "{}", c.tool_ref);
        assert_eq!(d.reason, "destination_invalid", "{}", c.tool_ref);
    }
}

#[test]
fn list_skips_the_judge() {
    let c = RoutinesCase::new("routines@1:list", RiskClass::Read);
    for judge in [
        JudgeResult::Ask,
        JudgeResult::Unavailable,
        JudgeResult::Block,
    ] {
        let d = c.eval(judge);
        assert_eq!(d.outcome, Outcome::Allow, "{judge:?}");
        assert_eq!(d.reason, "routines_read", "{judge:?}");
    }
}

/// #544: an unattended run may not create a routine unless a human says yes.
#[test]
fn an_unattended_create_asks_a_human_and_is_not_silently_allowed() {
    for tool_ref in ["routines@1:create", "routines@2:create"] {
        let mut c = RoutinesCase::new(tool_ref, RiskClass::WriteReversible);
        c.unattended = true;
        for judge in [
            JudgeResult::Allow,
            JudgeResult::Ask,
            JudgeResult::Unavailable,
        ] {
            let d = c.eval(judge);
            assert_eq!(
                (d.outcome, d.stage.as_str(), d.reason.as_str()),
                (
                    Outcome::Ask,
                    "always_ask",
                    "always_ask_unattended_routine_create"
                ),
                "{tool_ref} {judge:?}"
            );
        }
    }
}

#[test]
fn an_approved_unattended_create_is_allowed() {
    let mut c = RoutinesCase::new("routines@1:create", RiskClass::WriteReversible);
    (c.unattended, c.approved) = (true, true);
    let d = c.eval(JudgeResult::Allow);
    assert_eq!(d.outcome, Outcome::Allow, "{d:?}");
}

#[test]
fn an_unattended_proactive_create_is_blocked_never_asked() {
    let mut c = RoutinesCase::new("routines@1:create", RiskClass::WriteReversible);
    (c.unattended, c.mode) = (true, AgentMode::Proactive);
    for approved in [false, true] {
        c.approved = approved;
        assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Block);
    }
}

#[test]
fn an_attended_create_does_not_take_the_unattended_always_ask() {
    let c = RoutinesCase::new("routines@1:create", RiskClass::WriteReversible);
    let d = c.eval(JudgeResult::Allow);
    assert_eq!((d.outcome, d.stage.as_str()), (Outcome::Allow, "grant"));
}

/// #544: resuming a routine that was enabled before is allowed with no human present; so are the
/// other reversible actions. Only create asks.
#[test]
fn an_unattended_resume_is_allowed() {
    for tool_ref in ["routines@1:resume", "routines@1:pause", "routines@1:update"] {
        let mut c = RoutinesCase::new(tool_ref, RiskClass::WriteReversible);
        c.unattended = true;
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(
            (d.outcome, d.stage.as_str()),
            (Outcome::Allow, "grant"),
            "{tool_ref}"
        );
        assert_eq!(d.reason, "grant_allow", "{tool_ref}");
    }
}
