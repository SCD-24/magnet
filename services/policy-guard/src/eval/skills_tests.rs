//! Evaluation tests for the worker-executed `skills@` tool on `internal:skills`.

use serde_json::json;

use super::*;

const SKILLS_DEST: &str = "internal:skills";

/// A skills action; `destination` and `domains` default to the legitimate pairing.
struct SkillsCase {
    tool_ref: &'static str,
    destination: &'static str,
    domains: Vec<String>,
    risk: RiskClass,
    taint: Vec<String>,
    mode: AgentMode,
}

impl SkillsCase {
    fn new(tool_ref: &'static str, risk: RiskClass) -> Self {
        Self {
            tool_ref,
            destination: SKILLS_DEST,
            domains: vec![SKILLS_DEST.to_string()],
            risk,
            taint: vec![],
            mode: AgentMode::Normal,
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
            mode: self.mode,
            risk: self.risk,
            allowed_domains: &self.domains,
            credential_handle: "",
            destination_arg: "",
            grant: Some(&g),
            rules: &[],
            approved: false,
            control_held_by_user: false,
            unattended: false,
            restart: None,
        };
        evaluate(&ctx, judge)
    }
}

#[test]
fn skills_tools_are_worker_executed_but_not_runtime_executed() {
    assert!(is_worker_executed("skills@1:read"));
    assert!(!is_worker_executed("files@1:read"));
    assert!(!is_runtime_executed("skills@1:read"));
}

#[test]
fn a_read_skips_the_judge_in_either_mode() {
    for mode in [AgentMode::Normal, AgentMode::Proactive] {
        let mut c = SkillsCase::new("skills@1:read", RiskClass::Read);
        c.mode = mode;
        c.taint = vec!["web".to_string()];
        for judge in [
            JudgeResult::Ask,
            JudgeResult::Unavailable,
            JudgeResult::Block,
        ] {
            let d = c.eval(judge);
            assert_eq!(d.outcome, Outcome::Allow, "{mode:?} {judge:?}");
            assert_eq!(d.reason, "skills_read", "{mode:?} {judge:?}");
        }
    }
}

#[test]
fn a_wrong_prefix_or_destination_is_invalid() {
    let wrong_tool = SkillsCase::new("other@1:read", RiskClass::Read);
    let mut wrong_dest = SkillsCase::new("skills@1:read", RiskClass::Read);
    wrong_dest.destination = "internal:routines";
    wrong_dest.domains = vec!["internal:routines".to_string()];
    let mut wrong_domains = SkillsCase::new("skills@1:read", RiskClass::Read);
    wrong_domains.domains = vec![SKILLS_DEST.to_string(), "example.com".to_string()];
    let files_on_skills = SkillsCase::new("files@1:read", RiskClass::Read);
    for c in [wrong_tool, wrong_dest, wrong_domains, files_on_skills] {
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(d.outcome, Outcome::Block, "{}", c.tool_ref);
        assert_eq!(d.reason, "destination_invalid", "{}", c.tool_ref);
    }
}
