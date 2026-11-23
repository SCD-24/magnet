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
        }
    }

    fn eval(&self, judge: JudgeResult) -> Decision {
        let args = json!({});
        let g = Grant {
            mode: GrantMode::Allow,
            limits: serde_json::Value::Null,
            actions: Some(crate::eval::every_test_actions()),
        };
        let ctx = EvalCtx {
            agent_id: "AGENT",
            tool_ref: self.tool_ref,
            destination: self.destination,
            host: None,
            arguments: &args,
            taint: &self.taint,
            justification: "",
            mode: AgentMode::Normal,
            risk: self.risk,
            allowed_domains: &self.domains,
            credential_handle: "",
            destination_arg: "",
            grant: Some(&g),
            rules: &[],
            approved: false,
            control_held_by_user: false,
            unattended: self.unattended,
            restart: None,
        };
        evaluate(&ctx, judge)
    }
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
