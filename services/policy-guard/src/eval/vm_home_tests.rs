//! Tests of `~/` home paths of `files@1`: reads, writes and edits skip the judge, a home write or
//! edit takes the computer write's taint rule, a home delete is unchanged, and home content taints.

use serde_json::{json, Value};

use super::taint::TAINT_LABEL_WEB;
use super::vm_home::is_vm_home;
use super::*;

const MODES: [GateMode; 3] = [GateMode::Off, GateMode::Shadow, GateMode::Enforce];
const READS: [&str; 4] = [
    "files@1:read",
    "files@1:list",
    "files@1:grep",
    "files@1:glob",
];
const WRITES: [&str; 2] = ["files@1:write", "files@1:edit"];
const DELETE: &str = "files@1:delete";
const HOME: &str = "~/repos/app/src/a.ts";

/// The arguments of `tool_ref` naming `path` (a list names it as its prefix).
fn args(tool_ref: &str, path: &str) -> Value {
    if tool_ref == "files@1:list" {
        return json!({"prefix": path});
    }
    json!({"path": path, "content": "x", "old_string": "x", "new_string": "y"})
}

/// One files call, as the handlers build it.
struct Call<'a> {
    tool_ref: &'a str,
    risk: RiskClass,
    args: Value,
    taint: Vec<String>,
    unattended: bool,
}

impl<'a> Call<'a> {
    fn new(tool_ref: &'a str, risk: RiskClass, path: &str) -> Self {
        Self {
            tool_ref,
            risk,
            args: args(tool_ref, path),
            taint: Vec::new(),
            unattended: false,
        }
    }

    fn tainted(mut self) -> Self {
        self.taint = vec![TAINT_LABEL_WEB.to_string()];
        self
    }

    /// The stages before the judge, under the Guard gate `gate` and the VM gate `vm`.
    fn stages(&self, gate: GateMode, vm: GateMode) -> Stage {
        self.with_ctx(|ctx| run_stages(gate, vm, ctx))
    }

    /// The decision through the stages and an agreeing judge.
    fn decide(&self, gate: GateMode, vm: GateMode) -> Decision {
        self.with_ctx(|ctx| match run_stages(gate, vm, ctx) {
            Stage::Done(d) => d,
            Stage::NeedsJudge(base) => finish(gate, vm, ctx, base, JudgeResult::Allow),
        })
    }

    /// Runs `f` on the call's context, granted and bound to `internal:files`.
    fn with_ctx<R>(&self, f: impl FnOnce(&EvalCtx<'_>) -> R) -> R {
        let domains = [INTERNAL_FILES_DESTINATION.to_string()];
        let grant = Grant {
            mode: GrantMode::Allow,
            limits: Value::Null,
            actions: Some(crate::eval::every_test_actions()),
        };
        f(&EvalCtx {
            agent_id: "AGENT",
            tool_ref: self.tool_ref,
            destination: INTERNAL_FILES_DESTINATION,
            host: None,
            arguments: &self.args,
            taint: &self.taint,
            justification: "",
            mode: AgentMode::Normal,
            risk: self.risk,
            allowed_domains: &domains,
            credential_handle: "",
            destination_arg: "",
            grant: Some(&grant),
            rules: &[],
            approved: false,
            control_held_by_user: false,
            unattended: self.unattended,
            restart: None,
        })
    }
}

fn skipped(reason: &str) -> Stage {
    Stage::Done(Decision::allow(STAGE_GRANT, reason))
}

#[test]
fn only_the_seven_actions_on_a_tilde_slash_path_are_home() {
    for tool_ref in READS.into_iter().chain(WRITES).chain([DELETE]) {
        assert!(is_vm_home(tool_ref, &args(tool_ref, HOME)), "{tool_ref}");
        for path in ["~", "~x/a", "/~/a", "a/~/b", "repos/a.ts"] {
            assert!(
                !is_vm_home(tool_ref, &args(tool_ref, path)),
                "{tool_ref} {path}"
            );
        }
    }
    assert!(!is_vm_home("files@1:view", &json!({"path": HOME})));
    assert!(!is_vm_home("computer@1:read", &json!({"path": HOME})));
    assert!(!is_vm_home("files@1:list", &json!({"path": HOME})));
    assert!(!is_vm_home("files@1:read", &json!({"path": 5})));
}

#[test]
fn home_reads_skip_the_judge_as_files_reads() {
    for tool_ref in READS {
        let call = Call::new(tool_ref, RiskClass::Read, HOME).tainted();
        let stage = call.stages(GateMode::Off, GateMode::Off);
        assert_eq!(stage, skipped("files_read"), "{tool_ref}");
    }
}

#[test]
fn home_writes_and_edits_skip_the_judge_with_their_own_reason() {
    for tool_ref in WRITES {
        let call = Call::new(tool_ref, RiskClass::WriteReversible, HOME);
        for gate in MODES {
            assert_eq!(
                call.stages(gate, gate),
                skipped("vm_home_write"),
                "{tool_ref}"
            );
        }
    }
}

#[test]
fn a_tainted_home_write_asks_unless_both_gates_enforce() {
    let ask = Decision::ask(STAGE_TAINT, "tainted_input");
    for tool_ref in WRITES {
        let call = Call::new(tool_ref, RiskClass::WriteReversible, HOME).tainted();
        for gate in MODES {
            for vm in MODES {
                let both = gate == GateMode::Enforce && vm == GateMode::Enforce;
                let want = if both {
                    Decision::allow(STAGE_GRANT, "vm_home_write")
                } else {
                    ask.clone()
                };
                assert_eq!(call.decide(gate, vm), want, "{tool_ref} {gate:?} {vm:?}");
            }
        }
    }
}

#[test]
fn a_non_home_files_write_is_still_judged_and_always_exempt_from_taint() {
    for tool_ref in WRITES {
        for path in ["notes/a.txt", "/page.txt"] {
            let call = Call::new(tool_ref, RiskClass::WriteReversible, path);
            let judged = Stage::NeedsJudge(Decision::allow(STAGE_GRANT, "grant_allow"));
            assert_eq!(call.stages(GateMode::Off, GateMode::Off), judged, "{path}");
            let tainted = call.tainted();
            for gate in MODES {
                let d = tainted.decide(gate, GateMode::Off);
                assert_eq!(
                    d,
                    Decision::allow(STAGE_GRANT, "grant_allow"),
                    "{path} {gate:?}"
                );
            }
        }
    }
}

#[test]
fn a_home_delete_stays_irreversible_judged_asked_when_tainted_and_refused_unattended() {
    let call = Call::new(DELETE, RiskClass::WriteIrreversible, HOME);
    let judged = Stage::NeedsJudge(Decision::allow(STAGE_GRANT, "grant_allow"));
    assert_eq!(call.stages(GateMode::Enforce, GateMode::Enforce), judged);
    let tainted = Call::new(DELETE, RiskClass::WriteIrreversible, HOME).tainted();
    let ask = Decision::ask(STAGE_TAINT, "tainted_input");
    assert_eq!(tainted.decide(GateMode::Enforce, GateMode::Enforce), ask);
    let mut alone = Call::new(DELETE, RiskClass::WriteIrreversible, HOME);
    alone.unattended = true;
    let block = Decision::block(STAGE_HARD, "unattended_high_risk");
    assert_eq!(alone.decide(GateMode::Enforce, GateMode::Enforce), block);
}

const NONE: [String; 0] = [];

#[test]
fn home_content_taints_once_the_gate_enforces() {
    let web = [TAINT_LABEL_WEB.to_string()];
    let shown = READS.map(|r| (r, RiskClass::Read));
    let edit = ("files@1:edit", RiskClass::WriteReversible);
    for (tool_ref, risk) in shown.into_iter().chain([edit]) {
        let a = args(tool_ref, HOME);
        assert_eq!(labels_to_write(tool_ref, risk, &a, GateMode::Enforce), web);
        for mode in [GateMode::Off, GateMode::Shadow] {
            assert_eq!(
                labels_to_write(tool_ref, risk, &a, mode),
                NONE,
                "{tool_ref}"
            );
        }
        let own = args(tool_ref, "repos/a.ts");
        assert_eq!(
            labels_to_write(tool_ref, risk, &own, GateMode::Enforce),
            NONE
        );
    }
}

#[test]
fn a_home_write_or_delete_brings_no_content() {
    for (tool_ref, risk) in [
        ("files@1:write", RiskClass::WriteReversible),
        (DELETE, RiskClass::WriteIrreversible),
    ] {
        let a = args(tool_ref, HOME);
        assert_eq!(labels_to_write(tool_ref, risk, &a, GateMode::Enforce), NONE);
    }
}
