//! Evaluation tests for the worker-executed `rooms@` tool on `internal:rooms`.

use serde_json::json;

use super::*;

const ROOMS_DEST: &str = "internal:rooms";

/// A rooms action; `destination` and `domains` default to the legitimate pairing.
struct RoomsCase {
    tool_ref: &'static str,
    destination: &'static str,
    domains: Vec<String>,
    taint: Vec<String>,
    mode: AgentMode,
    risk: RiskClass,
}

impl RoomsCase {
    /// A read-risk case, as list and read are; a write sets `risk` itself.
    fn new(tool_ref: &'static str) -> Self {
        Self {
            tool_ref,
            destination: ROOMS_DEST,
            domains: vec![ROOMS_DEST.to_string()],
            taint: vec![],
            mode: AgentMode::Normal,
            risk: RiskClass::Read,
        }
    }

    /// A `rooms@1:post` case: a reversible write on the rooms destination.
    fn post() -> Self {
        Self {
            risk: RiskClass::WriteReversible,
            ..Self::new("rooms@1:post")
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
fn rooms_actions_are_worker_executed_but_not_runtime_executed() {
    assert!(is_worker_executed("rooms@1:list"));
    assert!(is_worker_executed("rooms@1:read"));
    assert!(is_worker_executed("rooms@1:post"));
    assert!(!is_runtime_executed("rooms@1:read"));
    assert!(!is_runtime_executed("rooms@1:post"));
}

#[test]
fn list_and_read_skip_the_judge_and_a_tainted_read_does_not_ask() {
    for tool_ref in ["rooms@1:list", "rooms@1:read"] {
        for mode in [AgentMode::Normal, AgentMode::Proactive] {
            let mut c = RoomsCase::new(tool_ref);
            c.mode = mode;
            c.taint = vec!["web".to_string()];
            for judge in [
                JudgeResult::Allow,
                JudgeResult::Ask,
                JudgeResult::Unavailable,
                JudgeResult::Block,
            ] {
                let d = c.eval(judge);
                assert_eq!(d.outcome, Outcome::Allow, "{tool_ref} {mode:?} {judge:?}");
                assert_eq!(d.reason, "rooms_read", "{tool_ref} {mode:?} {judge:?}");
            }
        }
    }
}

#[test]
fn post_is_allowed_untainted_without_the_judge() {
    let c = RoomsCase::post();
    for judge in [
        JudgeResult::Allow,
        JudgeResult::Ask,
        JudgeResult::Unavailable,
        JudgeResult::Block,
    ] {
        let d = c.eval(judge);
        assert_eq!(d.outcome, Outcome::Allow, "{judge:?}");
        assert_eq!(d.reason, "rooms_post", "{judge:?}");
    }
}

#[test]
fn a_tainted_post_asks_like_any_hand_off() {
    let mut c = RoomsCase::post();
    c.taint = vec!["web".to_string()];
    for judge in [
        JudgeResult::Allow,
        JudgeResult::Ask,
        JudgeResult::Unavailable,
        JudgeResult::Block,
    ] {
        let d = c.eval(judge);
        assert_eq!(d.outcome, Outcome::Ask, "{judge:?}");
        assert_eq!(d.reason, "tainted_input", "{judge:?}");
    }
}

#[test]
fn a_read_risk_post_gets_no_rooms_read_skip() {
    // A caller that labels post as READ: the read skip does not apply, so the judge decides.
    // With a judge ALLOW the guard allows it, and the worker executes it. Tightening past this
    // needs a catalog check in hard.rs or the caller, outside this file set.
    let c = RoomsCase::new("rooms@1:post");
    let allow = c.eval(JudgeResult::Allow);
    assert_eq!(allow.outcome, Outcome::Allow);
    assert_eq!(allow.reason, "grant_allow");
    assert_eq!(c.eval(JudgeResult::Ask).outcome, Outcome::Ask);
    assert_eq!(c.eval(JudgeResult::Block).outcome, Outcome::Block);
}

#[test]
fn an_unknown_action_or_version_is_invalid() {
    let mut delete = RoomsCase::new("rooms@1:delete");
    delete.risk = RiskClass::WriteIrreversible;
    let mut post_v2 = RoomsCase::post();
    post_v2.tool_ref = "rooms@2:post";
    for c in [post_v2, delete, RoomsCase::new("rooms@2:read")] {
        for judge in [JudgeResult::Allow, JudgeResult::Ask] {
            let d = c.eval(judge);
            assert_eq!(d.outcome, Outcome::Block, "{} {judge:?}", c.tool_ref);
            assert_eq!(d.reason, "destination_invalid", "{} {judge:?}", c.tool_ref);
        }
    }
}

#[test]
fn a_wrong_destination_or_pairing_is_invalid() {
    let mut wrong_dest = RoomsCase::new("rooms@1:read");
    wrong_dest.destination = "internal:skills";
    wrong_dest.domains = vec!["internal:skills".to_string()];
    let mut post_wrong_dest = RoomsCase::post();
    post_wrong_dest.destination = "internal:skills";
    post_wrong_dest.domains = vec!["internal:skills".to_string()];
    let mut wrong_domains = RoomsCase::new("rooms@1:read");
    wrong_domains.domains = vec![ROOMS_DEST.to_string(), "example.com".to_string()];
    let skills_on_rooms = RoomsCase::new("skills@1:read");
    for c in [wrong_dest, post_wrong_dest, wrong_domains, skills_on_rooms] {
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(d.outcome, Outcome::Block, "{}", c.tool_ref);
        assert_eq!(d.reason, "destination_invalid", "{}", c.tool_ref);
    }
}
