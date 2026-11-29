//! Evaluation tests for the worker-executed `work_item@` tool on `internal:work_item` (ADR 0003,
//! WP3): the exact-ref rule, the judge skips, the pairing with its destination, the taint ASK on a
//! write with no exemption and its lift in enforce only, and the labels a read writes.

use serde_json::{json, Value};

use super::work_item::{
    is_work_item_read, is_worker_executed, shows_work_item_content, WORK_ITEM_CREATE_REF,
    WORK_ITEM_FACT_REF, WORK_ITEM_HANDOFF_REF, WORK_ITEM_LIST_REF, WORK_ITEM_SHOW_REF,
    WORK_ITEM_STATE_REF, WORK_ITEM_UPDATE_REF,
};
use super::*;

const DEST: &str = "internal:work_item";

const READS: [&str; 2] = [WORK_ITEM_SHOW_REF, WORK_ITEM_LIST_REF];
const WRITES: [&str; 5] = [
    WORK_ITEM_CREATE_REF,
    WORK_ITEM_FACT_REF,
    WORK_ITEM_STATE_REF,
    WORK_ITEM_HANDOFF_REF,
    WORK_ITEM_UPDATE_REF,
];
const INVALID: [&str; 6] = [
    "work_item@1:bogus",
    "work_item@2:show",
    "work_item@2:create",
    "work_item@1:show2",
    "work_item@",
    "work_item",
];

const GATES: [GateMode; 3] = [GateMode::Off, GateMode::Shadow, GateMode::Enforce];

const JUDGES: [JudgeResult; 4] = [
    JudgeResult::Allow,
    JudgeResult::Ask,
    JudgeResult::Unavailable,
    JudgeResult::Block,
];

/// A work-item call; `destination` and `domains` default to the legitimate pairing.
struct ItemCase {
    tool_ref: &'static str,
    destination: &'static str,
    domains: Vec<String>,
    taint: Vec<String>,
    mode: AgentMode,
    risk: RiskClass,
}

impl ItemCase {
    /// `tool_ref` at its catalogue risk class: READ for show and list, a reversible write else.
    fn new(tool_ref: &'static str) -> Self {
        let risk = if is_work_item_read(tool_ref) {
            RiskClass::Read
        } else {
            RiskClass::WriteReversible
        };
        Self {
            tool_ref,
            destination: DEST,
            domains: vec![DEST.to_string()],
            taint: vec![],
            mode: AgentMode::Normal,
            risk,
        }
    }

    fn tainted(tool_ref: &'static str) -> Self {
        Self {
            taint: vec!["web".to_string()],
            ..Self::new(tool_ref)
        }
    }

    fn with_ctx<R>(&self, f: impl FnOnce(&EvalCtx<'_>) -> R) -> R {
        let args = json!({"item": "01ARZ3NDEKTSV4RRFFQ69G5FAV"});
        let g = Grant {
            mode: GrantMode::Allow,
            limits: Value::Null,
            // Every action named here, so the grant gate passes and the destination check decides.
            actions: Some(
                crate::eval::every_test_actions()
                    .into_iter()
                    .chain(
                        [
                            "create", "show", "list", "fact", "state", "handoff", "update",
                            "bogus", "show2",
                        ]
                        .map(String::from),
                    )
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

    /// The decision after the handler's hand-off lift in `gate_mode`.
    fn eval_lifted(&self, gate_mode: GateMode, judge: JudgeResult) -> Decision {
        self.with_ctx(|ctx| lift_room_post(gate_mode, ctx, evaluate(ctx, judge)))
    }
}

fn verdict(d: &Decision) -> (Outcome, &str, &str) {
    (d.outcome, d.stage.as_str(), d.reason.as_str())
}

#[test]
fn only_the_seven_exact_refs_are_worker_executed() {
    assert_eq!(WORK_ITEM_PREFIX, "work_item@");
    assert_eq!(INTERNAL_WORK_ITEM_DESTINATION, DEST);
    assert_eq!(
        WORK_ITEM_REFS,
        [
            "work_item@1:create",
            "work_item@1:show",
            "work_item@1:list",
            "work_item@1:fact",
            "work_item@1:state",
            "work_item@1:handoff",
            "work_item@1:update",
        ]
    );
    for tool_ref in WORK_ITEM_REFS {
        assert!(is_work_item_tool(tool_ref), "{tool_ref}");
        assert!(is_work_item_action(tool_ref), "{tool_ref}");
        assert!(is_worker_executed(tool_ref), "{tool_ref}");
        assert!(super::is_worker_executed(tool_ref), "{tool_ref}");
        assert!(!is_runtime_executed(tool_ref), "{tool_ref}");
    }
    for tool_ref in INVALID {
        assert!(!is_work_item_action(tool_ref), "{tool_ref}");
        assert!(!is_worker_executed(tool_ref), "{tool_ref}");
        assert!(!super::is_worker_executed(tool_ref), "{tool_ref}");
    }
    assert!(is_work_item_tool("work_item@2:show"));
    assert!(!is_work_item_tool("plan@1:show"));
}

#[test]
fn only_show_and_list_show_item_content() {
    for tool_ref in READS {
        assert!(shows_work_item_content(tool_ref), "{tool_ref}");
    }
    for tool_ref in WRITES.into_iter().chain(INVALID) {
        assert!(!shows_work_item_content(tool_ref), "{tool_ref}");
    }
}

#[test]
fn an_untainted_read_or_write_skips_the_judge() {
    for (refs, reason) in [
        (&READS[..], "work_item_read"),
        (&WRITES[..], "work_item_write"),
    ] {
        for &tool_ref in refs {
            let c = ItemCase::new(tool_ref);
            for judge in JUDGES {
                assert_eq!(
                    verdict(&c.eval(judge)),
                    (Outcome::Allow, STAGE_GRANT, reason),
                    "{tool_ref} {judge:?}"
                );
            }
        }
    }
}

#[test]
fn a_mismatched_risk_class_gets_no_skip() {
    // A write labelled READ, or a read labelled a write, takes no skip: the judge decides.
    for tool_ref in [WORK_ITEM_SHOW_REF, WORK_ITEM_CREATE_REF] {
        let mut c = ItemCase::new(tool_ref);
        c.risk = if c.risk == RiskClass::Read {
            RiskClass::WriteReversible
        } else {
            RiskClass::Read
        };
        assert_eq!(
            verdict(&c.eval(JudgeResult::Block)),
            (Outcome::Block, STAGE_JUDGE, "judge_block"),
            "{tool_ref}"
        );
    }
}

#[test]
fn an_irreversible_risk_class_gets_no_skip() {
    let mut c = ItemCase::new(WORK_ITEM_STATE_REF);
    c.risk = RiskClass::WriteIrreversible;
    assert_eq!(c.eval(JudgeResult::Block).outcome, Outcome::Block);
    assert_ne!(c.eval(JudgeResult::Allow).reason, "work_item_write");
}

#[test]
fn a_proactive_task_cannot_write_an_item() {
    for tool_ref in WRITES {
        let mut c = ItemCase::new(tool_ref);
        c.mode = AgentMode::Proactive;
        assert_eq!(
            verdict(&c.eval(JudgeResult::Allow)),
            (Outcome::Block, "mode", "proactive_write_blocked"),
            "{tool_ref}"
        );
    }
}

#[test]
fn an_unknown_action_or_version_is_invalid() {
    // The refs with an action reach the destination check; `work_item@` and `work_item` name no
    // action, so the grant gate blocks them first (`the_accepted_pairing_is_internal_runtime`
    // covers them as well).
    let invalid = (Outcome::Block, STAGE_HARD, "destination_invalid");
    for tool_ref in INVALID[..4].iter().copied() {
        let mut c = ItemCase::new(tool_ref);
        c.risk = RiskClass::Read;
        for judge in [JudgeResult::Allow, JudgeResult::Ask] {
            assert_eq!(verdict(&c.eval(judge)), invalid, "{tool_ref} {judge:?}");
        }
        c.risk = RiskClass::WriteReversible;
        assert_eq!(verdict(&c.eval(JudgeResult::Allow)), invalid, "{tool_ref}");
    }
    for tool_ref in INVALID[4..].iter().copied() {
        let d = ItemCase::new(tool_ref).eval(JudgeResult::Allow);
        assert_eq!(d.outcome, Outcome::Block, "{tool_ref}");
    }
}

#[test]
fn a_wrong_destination_or_pairing_is_invalid() {
    let invalid = (Outcome::Block, STAGE_HARD, "destination_invalid");
    for tool_ref in [WORK_ITEM_SHOW_REF, WORK_ITEM_HANDOFF_REF] {
        let mut wrong_dest = ItemCase::new(tool_ref);
        wrong_dest.destination = "internal:plan";
        wrong_dest.domains = vec!["internal:plan".to_string()];
        let mut dest_only = ItemCase::new(tool_ref);
        dest_only.destination = "internal:plan";
        let mut extra_domain = ItemCase::new(tool_ref);
        extra_domain.domains = vec![DEST.to_string(), "example.com".to_string()];
        let mut no_domains = ItemCase::new(tool_ref);
        no_domains.domains = vec![];
        for c in [wrong_dest, dest_only, extra_domain, no_domains] {
            let d = c.eval(JudgeResult::Allow);
            assert_eq!(verdict(&d), invalid, "{} {:?}", c.tool_ref, c.domains);
        }
    }
    // Another tool on the work-item destination.
    let mut plan_on_item = ItemCase::new(WORK_ITEM_SHOW_REF);
    plan_on_item.tool_ref = "plan@1:show";
    assert_eq!(verdict(&plan_on_item.eval(JudgeResult::Allow)), invalid);
}

#[test]
fn the_accepted_pairing_is_internal_runtime() {
    for tool_ref in WORK_ITEM_REFS {
        let ok = ItemCase::new(tool_ref).with_ctx(sandbox::is_internal_runtime);
        assert!(ok, "{tool_ref}");
    }
    for tool_ref in INVALID {
        let ok = ItemCase::new(tool_ref).with_ctx(sandbox::is_internal_runtime);
        assert!(!ok, "{tool_ref}");
    }
}

#[test]
fn a_tainted_write_asks_and_only_enforce_lifts_it() {
    // No taint exemption for `internal:work_item` (ADR 0003): the taint ASK stays in every gate
    // mode, and only the hand-off lift in enforce turns it into an ALLOW.
    for tool_ref in WRITES {
        let c = ItemCase::tainted(tool_ref);
        for judge in JUDGES {
            let d = c.eval(judge);
            assert_eq!(
                verdict(&d),
                (Outcome::Ask, STAGE_TAINT, "tainted_input"),
                "{tool_ref} {judge:?}"
            );
            for gate in [GateMode::Off, GateMode::Shadow] {
                let kept = c.eval_lifted(gate, judge);
                assert_eq!(verdict(&kept), verdict(&d), "{tool_ref} {gate:?} {judge:?}");
            }
            let lifted = c.eval_lifted(GateMode::Enforce, judge);
            assert_eq!(
                verdict(&lifted),
                (Outcome::Allow, STAGE_TAINT, REASON_HANDOFF_LIFTED),
                "{tool_ref} {judge:?}"
            );
        }
    }
}

#[test]
fn a_tainted_write_is_not_taint_exempt_in_any_gate_mode() {
    let allow = Decision::allow(STAGE_GRANT, "work_item_write");
    for tool_ref in WRITES {
        let c = ItemCase::tainted(tool_ref);
        for gate in GATES {
            for vm_gate in GATES {
                let d = c.with_ctx(|ctx| apply_taint_in(gate, vm_gate, ctx, allow.clone()));
                assert_eq!(
                    verdict(&d),
                    (Outcome::Ask, STAGE_TAINT, "tainted_input"),
                    "{tool_ref} {gate:?} {vm_gate:?}"
                );
            }
        }
    }
}

#[test]
fn a_tainted_read_is_not_blocked() {
    for tool_ref in READS {
        let c = ItemCase::tainted(tool_ref);
        for gate in GATES {
            assert_eq!(
                verdict(&c.eval_lifted(gate, JudgeResult::Block)),
                (Outcome::Allow, STAGE_GRANT, "work_item_read"),
                "{tool_ref} {gate:?}"
            );
        }
    }
}

#[test]
fn the_lift_leaves_other_decisions_and_refs_alone() {
    let rule_ask = Decision::ask(STAGE_USER_RULES, "rule_ask");
    let taint_ask = Decision::ask(STAGE_TAINT, "tainted_input");
    let c = ItemCase::tainted(WORK_ITEM_STATE_REF);
    let kept = c.with_ctx(|ctx| lift_room_post(GateMode::Enforce, ctx, rule_ask.clone()));
    assert_eq!(verdict(&kept), verdict(&rule_ask));
    // A read, an invalid ref or another version is never lifted, even with a taint ASK in hand.
    for tool_ref in READS.into_iter().chain(INVALID) {
        let mut c = ItemCase::tainted(WORK_ITEM_STATE_REF);
        c.tool_ref = tool_ref;
        let kept = c.with_ctx(|ctx| lift_room_post(GateMode::Enforce, ctx, taint_ask.clone()));
        assert_eq!(verdict(&kept), verdict(&taint_ask), "{tool_ref}");
    }
}

#[test]
fn show_and_list_label_the_task_web_only_in_enforce() {
    let args = json!({});
    for tool_ref in READS {
        assert_eq!(
            labels_to_write(tool_ref, RiskClass::Read, &args, GateMode::Enforce),
            vec!["web".to_string()],
            "{tool_ref}"
        );
        for gate in [GateMode::Off, GateMode::Shadow] {
            assert!(
                labels_to_write(tool_ref, RiskClass::Read, &args, gate).is_empty(),
                "{tool_ref} {gate:?}"
            );
        }
    }
    for tool_ref in WRITES {
        for gate in GATES {
            assert!(
                labels_to_write(tool_ref, RiskClass::WriteReversible, &args, gate).is_empty(),
                "{tool_ref} {gate:?}"
            );
        }
    }
    // An invalid READ-risk ref is not worker-executed, so it falls to the generic read rule.
    assert_eq!(
        labels_to_write(
            "work_item@2:show",
            RiskClass::Read,
            &args,
            GateMode::Enforce
        ),
        vec!["web".to_string()]
    );
}
