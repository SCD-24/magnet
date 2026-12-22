use serde_json::{json, Value};

use super::decision::{is_worker_executed, DECISION_PREFIX, DECISION_RECORD_REF};
use super::taint::apply_taint_in;
use super::*;

const DEST: &str = "internal:decision";
const GATES: [GateMode; 3] = [GateMode::Off, GateMode::Shadow, GateMode::Enforce];
const JUDGES: [JudgeResult; 4] = [
    JudgeResult::Allow,
    JudgeResult::Ask,
    JudgeResult::Unavailable,
    JudgeResult::Block,
];
const INVALID: [&str; 6] = [
    "decision@1:bogus",
    "decision@2:record",
    "decision@1:record2",
    "decision@1:",
    "decision@",
    "decision",
];

struct Case {
    tool_ref: &'static str,
    destination: &'static str,
    domains: Vec<String>,
    taint: Vec<String>,
    mode: AgentMode,
    risk: RiskClass,
}

impl Case {
    fn new() -> Self {
        Self {
            tool_ref: DECISION_RECORD_REF,
            destination: DEST,
            domains: vec![DEST.to_string()],
            taint: vec![],
            mode: AgentMode::Normal,
            risk: RiskClass::WriteReversible,
        }
    }

    fn tainted() -> Self {
        Self {
            taint: vec!["web".to_string()],
            ..Self::new()
        }
    }

    fn with_ctx<R>(&self, f: impl FnOnce(&EvalCtx<'_>) -> R) -> R {
        let args = json!({"text": "use Postgres"});
        let g = Grant {
            mode: GrantMode::Allow,
            limits: Value::Null,
            actions: Some(
                crate::eval::every_test_actions()
                    .into_iter()
                    .chain(["record".to_string()])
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
            unattended: false,
            restart: None,
        };
        f(&ctx)
    }

    fn eval(&self, judge: JudgeResult) -> Decision {
        self.with_ctx(|ctx| evaluate(ctx, judge))
    }
}

fn verdict(d: &Decision) -> (Outcome, &str, &str) {
    (d.outcome, d.stage.as_str(), d.reason.as_str())
}

#[test]
fn only_the_exact_record_ref_is_worker_executed() {
    assert_eq!(DECISION_PREFIX, "decision@");
    assert_eq!(DECISION_RECORD_REF, "decision@1:record");
    assert_eq!(INTERNAL_DECISION_DESTINATION, DEST);
    assert!(is_decision_tool(DECISION_RECORD_REF));
    assert!(is_decision_action(DECISION_RECORD_REF));
    assert!(is_worker_executed(DECISION_RECORD_REF));
    assert!(super::is_worker_executed(DECISION_RECORD_REF));
    assert!(!is_runtime_executed(DECISION_RECORD_REF));
    for tool_ref in INVALID {
        assert!(!is_decision_action(tool_ref), "{tool_ref}");
        assert!(!is_worker_executed(tool_ref), "{tool_ref}");
        assert!(!super::is_worker_executed(tool_ref), "{tool_ref}");
    }
}

#[test]
fn an_untainted_record_skips_the_judge() {
    let c = Case::new();
    for judge in JUDGES {
        assert_eq!(
            verdict(&c.eval(judge)),
            (Outcome::Allow, STAGE_GRANT, "decision_record"),
            "{judge:?}"
        );
    }
}

#[test]
fn the_accepted_pairing_is_internal_runtime() {
    assert!(Case::new().with_ctx(sandbox::is_internal_runtime));
    for tool_ref in INVALID {
        let mut c = Case::new();
        c.tool_ref = tool_ref;
        assert!(!c.with_ctx(sandbox::is_internal_runtime), "{tool_ref}");
    }
}

#[test]
fn a_wrong_destination_or_pairing_is_invalid() {
    let invalid = (Outcome::Block, STAGE_HARD, "destination_invalid");
    let mut wrong_dest = Case::new();
    wrong_dest.destination = "internal:plan";
    wrong_dest.domains = vec!["internal:plan".to_string()];
    let mut dest_only = Case::new();
    dest_only.destination = "internal:plan";
    let mut extra_domain = Case::new();
    extra_domain.domains = vec![DEST.to_string(), "example.com".to_string()];
    let mut no_domains = Case::new();
    no_domains.domains = vec![];
    let mut plan_on_record = Case::new();
    plan_on_record.tool_ref = "plan@1:show";
    for c in [
        wrong_dest,
        dest_only,
        extra_domain,
        no_domains,
        plan_on_record,
    ] {
        assert_eq!(
            verdict(&c.eval(JudgeResult::Allow)),
            invalid,
            "{}",
            c.tool_ref
        );
    }
}

#[test]
fn an_unknown_action_or_version_is_invalid() {
    for tool_ref in INVALID {
        let mut c = Case::new();
        c.tool_ref = tool_ref;
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(d.outcome, Outcome::Block, "{tool_ref}");
    }
}

#[test]
fn a_mismatched_risk_class_gets_no_skip() {
    for risk in [RiskClass::Read, RiskClass::WriteIrreversible] {
        let mut c = Case::new();
        c.risk = risk;
        assert_ne!(
            c.eval(JudgeResult::Allow).reason,
            "decision_record",
            "{risk:?}"
        );
        assert_eq!(
            c.eval(JudgeResult::Block).outcome,
            Outcome::Block,
            "{risk:?}"
        );
    }
}

#[test]
fn a_proactive_task_cannot_record() {
    let mut c = Case::new();
    c.mode = AgentMode::Proactive;
    assert_eq!(
        verdict(&c.eval(JudgeResult::Allow)),
        (Outcome::Block, "mode", "proactive_write_blocked")
    );
}

#[test]
fn a_tainted_record_asks_under_enforce_and_in_every_gate_mode() {
    let allow = Decision::allow(STAGE_GRANT, "decision_record");
    let c = Case::tainted();
    for gate in GATES {
        for vm_gate in GATES {
            let d = c.with_ctx(|ctx| apply_taint_in(gate, vm_gate, ctx, allow.clone()));
            assert_eq!(
                verdict(&d),
                (Outcome::Ask, STAGE_TAINT, "tainted_input"),
                "{gate:?} {vm_gate:?}"
            );
        }
    }
    for judge in JUDGES {
        assert_eq!(
            verdict(&c.eval(judge)),
            (Outcome::Ask, STAGE_TAINT, "tainted_input"),
            "{judge:?}"
        );
    }
}

#[test]
fn a_tainted_round_under_enforce_asks_through_the_full_pipeline() {
    let c = Case::tainted();
    for judge in JUDGES {
        let d = c.with_ctx(
            |ctx| match run_stages(GateMode::Enforce, GateMode::Enforce, ctx) {
                Stage::Done(d) => d,
                Stage::NeedsJudge(base) => {
                    finish(GateMode::Enforce, GateMode::Enforce, ctx, base, judge)
                }
            },
        );
        assert_eq!(
            verdict(&d),
            (Outcome::Ask, STAGE_TAINT, "tainted_input"),
            "{judge:?}"
        );
    }
}

#[test]
fn a_tainted_record_is_never_lifted() {
    let c = Case::tainted();
    for judge in JUDGES {
        let d = c.eval(judge);
        for gate in GATES {
            let lifted = c.with_ctx(|ctx| lift_room_post(gate, ctx, d.clone()));
            assert_eq!(verdict(&lifted), verdict(&d), "{gate:?} {judge:?}");
            assert!(c.with_ctx(|ctx| taint_lift_host(gate, ctx, &d)).is_none());
            for (allowlisted, granted) in [(true, false), (false, true), (true, true)] {
                let facts = gate::DestinationFacts {
                    allowlisted,
                    granted,
                    ..Default::default()
                };
                let kept = c.with_ctx(|ctx| lift_approved_host(gate, ctx, &facts, d.clone()));
                assert_eq!(
                    verdict(&kept),
                    verdict(&d),
                    "{gate:?} {allowlisted} {granted}"
                );
            }
        }
    }
}

#[test]
fn a_record_labels_the_task_with_nothing() {
    let args = json!({"text": "x"});
    for gate in GATES {
        assert!(
            labels_to_write(DECISION_RECORD_REF, RiskClass::WriteReversible, &args, gate)
                .is_empty(),
            "{gate:?}"
        );
    }
}
