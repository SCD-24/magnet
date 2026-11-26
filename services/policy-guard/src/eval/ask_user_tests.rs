//! Evaluation tests for the worker-executed `ask_user@` tool on `internal:ask_user`: the exact-ref
//! rule, the judge skip of `ask_user@1:ask`, the taint ASK and its lift, and invalid pairings.

use serde_json::{json, Value};

use super::ask_user::{is_worker_executed, ASK_USER_ASK_REF};
use super::*;

const ASK_DEST: &str = "internal:ask_user";

/// An ask; `destination` and `domains` default to the legitimate pairing, `risk` to the catalog's
/// reversible write.
struct AskCase {
    tool_ref: &'static str,
    destination: &'static str,
    domains: Vec<String>,
    taint: Vec<String>,
    mode: AgentMode,
    risk: RiskClass,
    unattended: bool,
}

impl AskCase {
    fn new() -> Self {
        Self {
            tool_ref: ASK_USER_ASK_REF,
            destination: ASK_DEST,
            domains: vec![ASK_DEST.to_string()],
            taint: vec![],
            mode: AgentMode::Normal,
            risk: RiskClass::WriteReversible,
            unattended: false,
        }
    }

    fn tainted() -> Self {
        Self {
            taint: vec!["web".to_string()],
            ..Self::new()
        }
    }

    fn with_ctx<R>(&self, f: impl FnOnce(&EvalCtx<'_>) -> R) -> R {
        let args = json!({"question": "Which branch?"});
        let g = Grant {
            mode: GrantMode::Allow,
            limits: Value::Null,
            // The ask action and the invalid ones below, so the grant gate passes and the
            // destination check decides.
            actions: Some(
                crate::eval::every_test_actions()
                    .into_iter()
                    .chain(["ask", "answer", "ask2"].map(String::from))
                    .collect(),
            ),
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
            unattended: self.unattended,
            restart: None,
        };
        f(&ctx)
    }

    fn eval(&self, judge: JudgeResult) -> Decision {
        self.with_ctx(|ctx| evaluate(ctx, judge))
    }

    /// The decision after the handler's hand-off lift in `gate_mode`.
    fn eval_lifted(&self, gate_mode: GateMode, judge: JudgeResult) -> Decision {
        self.with_ctx(|ctx| lift_room_post(gate_mode, ctx, evaluate(ctx, judge)))
    }
}

const JUDGES: [JudgeResult; 4] = [
    JudgeResult::Allow,
    JudgeResult::Ask,
    JudgeResult::Unavailable,
    JudgeResult::Block,
];

fn verdict(d: &Decision) -> (Outcome, &str, &str) {
    (d.outcome, d.stage.as_str(), d.reason.as_str())
}

#[test]
fn only_the_exact_ask_ref_is_worker_executed() {
    assert_eq!(ASK_USER_ASK_REF, "ask_user@1:ask");
    assert_eq!(INTERNAL_ASK_USER_DESTINATION, ASK_DEST);
    assert!(is_ask_user_tool("ask_user@1:ask"));
    assert!(is_ask_user_tool("ask_user@2:other"));
    assert!(!is_ask_user_tool("rooms@1:post"));
    assert!(is_worker_executed(ASK_USER_ASK_REF));
    assert!(super::is_worker_executed("ask_user@1:ask"));
    assert!(!is_runtime_executed("ask_user@1:ask"));
    for tool_ref in [
        "ask_user@2:ask",
        "ask_user@1:answer",
        "ask_user@1:ask2",
        "ask_user@",
        "ask_user",
    ] {
        assert!(!is_worker_executed(tool_ref), "{tool_ref}");
        assert!(!super::is_worker_executed(tool_ref), "{tool_ref}");
    }
}

#[test]
fn an_untainted_ask_skips_the_judge() {
    let c = AskCase::new();
    for judge in JUDGES {
        let d = c.eval(judge);
        assert_eq!(
            verdict(&d),
            (Outcome::Allow, STAGE_GRANT, "ask_user_ask"),
            "{judge:?}"
        );
    }
}

#[test]
fn a_proactive_task_cannot_ask_like_any_other_write() {
    // Proactive mode blocks every non-READ action before the judge skip, as it does a room post.
    let mut c = AskCase::new();
    c.mode = AgentMode::Proactive;
    for judge in JUDGES {
        let d = c.eval(judge);
        assert_eq!(
            verdict(&d),
            (Outcome::Block, "mode", "proactive_write_blocked"),
            "{judge:?}"
        );
    }
}

#[test]
fn a_tainted_ask_asks_and_only_enforce_lifts_it_like_a_room_post() {
    let c = AskCase::tainted();
    for judge in JUDGES {
        let d = c.eval(judge);
        assert_eq!(
            verdict(&d),
            (Outcome::Ask, STAGE_TAINT, "tainted_input"),
            "{judge:?}"
        );
        for mode in [GateMode::Off, GateMode::Shadow] {
            let kept = c.eval_lifted(mode, judge);
            assert_eq!(verdict(&kept), verdict(&d), "{mode:?} {judge:?}");
        }
        let lifted = c.eval_lifted(GateMode::Enforce, judge);
        assert_eq!(
            verdict(&lifted),
            (Outcome::Allow, STAGE_TAINT, REASON_HANDOFF_LIFTED),
            "{judge:?}"
        );
    }
}

#[test]
fn the_lift_leaves_a_user_ask_rule_and_other_tools_alone() {
    let c = AskCase::tainted();
    let rule_ask = Decision::ask(STAGE_USER_RULES, "rule_ask");
    let kept = c.with_ctx(|ctx| lift_room_post(GateMode::Enforce, ctx, rule_ask.clone()));
    assert_eq!(verdict(&kept), verdict(&rule_ask));
    let mut v2 = AskCase::tainted();
    v2.tool_ref = "ask_user@2:ask";
    let taint_ask = Decision::ask(STAGE_TAINT, "tainted_input");
    let kept = v2.with_ctx(|ctx| lift_room_post(GateMode::Enforce, ctx, taint_ask.clone()));
    assert_eq!(verdict(&kept), verdict(&taint_ask));
}

#[test]
fn a_read_risk_ask_gets_no_skip() {
    // A caller that labels the ask as READ: no skip applies, so the judge decides.
    let mut c = AskCase::new();
    c.risk = RiskClass::Read;
    assert_eq!(
        verdict(&c.eval(JudgeResult::Block)),
        (Outcome::Block, STAGE_JUDGE, "judge_block")
    );
    assert_eq!(c.eval(JudgeResult::Ask).outcome, Outcome::Ask);
}

#[test]
fn an_unknown_action_or_version_is_invalid() {
    let invalid = (Outcome::Block, STAGE_HARD, "destination_invalid");
    for tool_ref in ["ask_user@2:ask", "ask_user@1:answer", "ask_user@1:ask2"] {
        let mut c = AskCase::new();
        c.tool_ref = tool_ref;
        for judge in [JudgeResult::Allow, JudgeResult::Ask] {
            assert_eq!(verdict(&c.eval(judge)), invalid, "{tool_ref} {judge:?}");
        }
    }
}

#[test]
fn a_wrong_destination_or_pairing_is_invalid() {
    let invalid = (Outcome::Block, STAGE_HARD, "destination_invalid");
    let mut wrong_dest = AskCase::new();
    wrong_dest.destination = "internal:rooms";
    wrong_dest.domains = vec!["internal:rooms".to_string()];
    let mut wrong_domains = AskCase::new();
    wrong_domains.domains = vec![ASK_DEST.to_string(), "example.com".to_string()];
    let mut no_domains = AskCase::new();
    no_domains.domains = vec![];
    let mut post_on_ask = AskCase::new();
    post_on_ask.tool_ref = "rooms@1:post";
    for c in [wrong_dest, wrong_domains, no_domains, post_on_ask] {
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(verdict(&d), invalid, "{} {:?}", c.tool_ref, c.domains);
    }
}

#[test]
fn an_unattended_run_cannot_ask_whatever_the_judge_says() {
    // A routine has no user to answer: blocked in the hard rules, before the grant gate, the judge
    // skip and the taint lift, for a tainted ask as well.
    let blocked = (Outcome::Block, STAGE_HARD, "unattended_ask_user");
    for mut c in [AskCase::new(), AskCase::tainted()] {
        c.unattended = true;
        for judge in JUDGES {
            assert_eq!(verdict(&c.eval(judge)), blocked, "{judge:?}");
            for mode in [GateMode::Off, GateMode::Shadow, GateMode::Enforce] {
                assert_eq!(
                    verdict(&c.eval_lifted(mode, judge)),
                    blocked,
                    "{mode:?} {judge:?}"
                );
            }
        }
    }
}

#[test]
fn an_unattended_ask_stays_blocked_at_any_risk_class_and_version() {
    for risk in [
        RiskClass::Read,
        RiskClass::WriteReversible,
        RiskClass::WriteIrreversible,
    ] {
        for tool_ref in [ASK_USER_ASK_REF, "ask_user@2:ask"] {
            let mut c = AskCase::new();
            c.unattended = true;
            c.risk = risk;
            c.tool_ref = tool_ref;
            let d = c.eval(JudgeResult::Allow);
            assert_eq!(
                verdict(&d),
                (Outcome::Block, STAGE_HARD, "unattended_ask_user")
            );
        }
    }
}

#[test]
fn an_attended_ask_is_not_blocked_by_the_unattended_rule() {
    // Control: the same ask with `unattended: false` still takes the judge skip.
    let d = AskCase::new().eval(JudgeResult::Block);
    assert_eq!(verdict(&d), (Outcome::Allow, STAGE_GRANT, "ask_user_ask"));
}
