use serde_json::{json, Value};

use super::super::{
    AgentMode, Grant, GrantMode, Stage, INTERNAL_COMPUTER_DESTINATION, INTERNAL_FILES_DESTINATION,
    INTERNAL_PLAN_DESTINATION, INTERNAL_SECRETS_DESTINATION, STAGE_GRANT, STAGE_HARD,
};
use super::*;

const ALLOWLISTED: DestinationFacts = DestinationFacts {
    allowlisted: true,
    granted: false,
    research_only: false,
};
const GRANTED: DestinationFacts = DestinationFacts {
    allowlisted: false,
    granted: true,
    research_only: false,
};

fn ctx(risk: RiskClass, host: Option<&'static str>) -> EvalCtx<'static> {
    static NULL: Value = Value::Null;
    EvalCtx {
        agent_id: "A",
        tool_ref: "mail@1:send",
        destination: "https://Api.Example.com./x",
        host,
        arguments: &NULL,
        taint: &[],
        justification: "",
        mode: AgentMode::Normal,
        risk,
        allowed_domains: &[],
        credential_handle: "",
        destination_arg: "",
        grant: None,
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    }
}

fn taint_ask() -> Decision {
    Decision::ask(STAGE_TAINT, "tainted_input")
}

const HOST: Option<&str> = Some("api.example.com");

#[test]
fn enforce_lifts_a_reversible_write_to_an_approved_host() {
    let c = ctx(RiskClass::WriteReversible, HOST);
    for facts in [ALLOWLISTED, GRANTED] {
        let d = lift_approved_host(GateMode::Enforce, &c, &facts, taint_ask());
        assert_eq!(
            d,
            Decision::allow(STAGE_TAINT, REASON_TAINT_LIFTED_APPROVED_HOST)
        );
    }
    let host = taint_lift_host(GateMode::Enforce, &c, &taint_ask());
    assert_eq!(host.as_deref(), Some("api.example.com"));
}

fn assert_kept(mode: GateMode, c: &EvalCtx<'_>, facts: DestinationFacts) {
    assert_eq!(
        lift_approved_host(mode, c, &facts, taint_ask()),
        taint_ask()
    );
}

#[test]
fn no_fact_no_lift_and_research_only_is_no_fact() {
    let facts = DestinationFacts {
        research_only: true,
        ..DestinationFacts::default()
    };
    let c = ctx(RiskClass::WriteReversible, HOST);
    assert_kept(GateMode::Enforce, &c, facts);
}

#[test]
fn off_and_shadow_never_lift_or_read_a_host() {
    let c = ctx(RiskClass::WriteReversible, HOST);
    for mode in [GateMode::Off, GateMode::Shadow] {
        assert_eq!(taint_lift_host(mode, &c, &taint_ask()), None);
        assert_kept(mode, &c, ALLOWLISTED);
    }
}

#[test]
fn another_risk_or_no_host_keeps_the_ask() {
    for risk in [
        RiskClass::Read,
        RiskClass::WriteIrreversible,
        RiskClass::Spend,
    ] {
        assert_kept(GateMode::Enforce, &ctx(risk, HOST), ALLOWLISTED);
    }
    let no_host = ctx(RiskClass::WriteReversible, None);
    assert_kept(GateMode::Enforce, &no_host, ALLOWLISTED);
}

#[test]
fn only_a_taint_stage_ask_lifts() {
    let write = ctx(RiskClass::WriteReversible, HOST);
    for d in [
        Decision::ask(STAGE_HARD, "grant_requires_approval"),
        Decision::block(STAGE_TAINT, "x"),
        Decision::allow(STAGE_GRANT, "grant_allow"),
    ] {
        let kept = lift_approved_host(GateMode::Enforce, &write, &ALLOWLISTED, d.clone());
        assert_eq!(kept, d);
    }
}

fn reversible<'a>(destination: &'a str, taint: &'a [String]) -> EvalCtx<'a> {
    static NULL: Value = Value::Null;
    EvalCtx {
        agent_id: "A",
        tool_ref: "computer@1:exec",
        destination,
        host: None,
        arguments: &NULL,
        taint,
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteReversible,
        allowed_domains: &[],
        credential_handle: "",
        destination_arg: "",
        grant: None,
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    }
}

#[test]
fn computer_write_is_taint_exempt_only_when_both_gates_enforce() {
    let labels = vec!["web".to_string()];
    let computer = reversible(INTERNAL_COMPUTER_DESTINATION, &labels);
    let exempt = |gate, vm| is_taint_exempt(gate, vm, &computer);
    assert!(exempt(GateMode::Enforce, GateMode::Enforce));
    for (gate, vm) in [
        (GateMode::Off, GateMode::Enforce),
        (GateMode::Shadow, GateMode::Enforce),
        (GateMode::Enforce, GateMode::Off),
        (GateMode::Enforce, GateMode::Shadow),
    ] {
        assert!(!exempt(gate, vm), "{gate:?} {vm:?}");
    }
    let allow = Decision::allow(STAGE_GRANT, "computer_write");
    let asked = apply_taint_in(
        GateMode::Enforce,
        GateMode::Shadow,
        &computer,
        allow.clone(),
    );
    assert_eq!(asked, Decision::ask(STAGE_TAINT, "tainted_input"));
    let kept = apply_taint_in(GateMode::Enforce, GateMode::Enforce, &computer, allow);
    assert_eq!(kept.reason, "computer_write");
    for gate in [GateMode::Off, GateMode::Shadow, GateMode::Enforce] {
        let files = reversible(INTERNAL_FILES_DESTINATION, &labels);
        let secrets = reversible(INTERNAL_SECRETS_DESTINATION, &labels);
        assert!(
            is_taint_exempt(gate, GateMode::Off, &files),
            "{gate:?} files"
        );
        assert!(is_taint_exempt(gate, GateMode::Off, &secrets), "{gate:?}");
    }
    let plan = EvalCtx {
        tool_ref: "plan@1:update",
        ..reversible(INTERNAL_PLAN_DESTINATION, &labels)
    };
    let allow = Decision::allow(STAGE_GRANT, "plan_write");
    for gate in [GateMode::Off, GateMode::Enforce] {
        let kept = apply_taint_in(gate, gate, &plan, allow.clone());
        assert_eq!(kept, allow, "{gate:?} plan");
    }
}

#[test]
fn run_stages_asks_a_tainted_computer_exec_unless_both_gates_enforce() {
    let args = Value::Null;
    let grant = Grant {
        mode: GrantMode::Allow,
        limits: Value::Null,
        actions: Some(crate::eval::every_test_actions()),
    };
    let domains = vec![INTERNAL_COMPUTER_DESTINATION.to_string()];
    let taint = vec!["page".to_string()];
    let ctx = EvalCtx {
        tool_ref: "computer@1:exec",
        destination: INTERNAL_COMPUTER_DESTINATION,
        arguments: &args,
        taint: &taint,
        allowed_domains: &domains,
        grant: Some(&grant),
        ..reversible(INTERNAL_COMPUTER_DESTINATION, &taint)
    };
    let stages = |gate, vm| super::super::run_stages(gate, vm, &ctx);
    for (gate, vm) in [
        (GateMode::Off, GateMode::Enforce),
        (GateMode::Enforce, GateMode::Shadow),
        (GateMode::Shadow, GateMode::Shadow),
    ] {
        let Stage::Done(asked) = stages(gate, vm) else {
            panic!("{gate:?} {vm:?}")
        };
        assert_eq!(asked, Decision::ask(STAGE_TAINT, "tainted_input"));
    }
    let on = stages(GateMode::Enforce, GateMode::Enforce);
    let Stage::Done(allowed) = on else {
        panic!("{on:?}")
    };
    assert_eq!(
        (allowed.outcome, allowed.reason.as_str()),
        (Outcome::Allow, "computer_write")
    );
}

fn labels(tool_ref: &str, risk: RiskClass, args: &Value, mode: GateMode) -> Vec<String> {
    labels_to_write(tool_ref, risk, args, mode)
}

#[test]
fn labels_to_write_taints_each_outside_content_row_in_enforce() {
    let none = Value::Null;
    let rows: [(&str, RiskClass, Value); 20] = [
        ("web_fetch@1:fetch", RiskClass::Read, none.clone()),
        ("web_search@1:search", RiskClass::Read, none.clone()),
        ("crm@1:lookup", RiskClass::Read, none.clone()),
        ("computer@1:exec", RiskClass::WriteReversible, none.clone()),
        ("computer@1:screenshot", RiskClass::Read, none.clone()),
        ("files@1:view", RiskClass::Read, json!({"path": "a.txt"})),
        (
            "files@1:read",
            RiskClass::Read,
            json!({"path": "/shared/a"}),
        ),
        (
            "files@1:list",
            RiskClass::Read,
            json!({"prefix": "/shared"}),
        ),
        (
            "files@1:grep",
            RiskClass::Read,
            json!({"path": "/shared", "pattern": "x"}),
        ),
        ("files@1:glob", RiskClass::Read, json!({"path": "/shared"})),
        ("rooms@1:read", RiskClass::Read, none.clone()),
        ("plan@1:show", RiskClass::Read, none.clone()),
        (
            "plan@1:map",
            RiskClass::WriteReversible,
            json!({"op": "read"}),
        ),
        (
            "memory@1:search",
            RiskClass::Read,
            json!({"sources": ["memory", "history"]}),
        ),
        ("web_fetch@2:fetch", RiskClass::Read, none.clone()),
        ("computer@1:read_page", RiskClass::Read, none.clone()),
        ("resolve_link@1:resolve", RiskClass::Read, none.clone()),
        ("linkedin_jobs@1:search", RiskClass::Read, none.clone()),
        ("linkedin_jobs@1:read", RiskClass::Read, none.clone()),
        ("computer@1:click", RiskClass::Read, none),
    ];
    for (tool_ref, risk, args) in rows {
        let got = labels(tool_ref, risk, &args, GateMode::Enforce);
        assert_eq!(got, vec!["web".to_string()], "{tool_ref}");
    }
}

#[test]
fn labels_to_write_leaves_everything_else_untainted() {
    let rows = [
        (
            "files@1:read",
            RiskClass::Read,
            json!({"path": "notes/a.txt"}),
        ),
        ("files@1:list", RiskClass::Read, json!({"prefix": "notes"})),
        ("files@1:list", RiskClass::Read, json!({})),
        ("files@1:grep", RiskClass::Read, json!({"path": "notes"})),
        (
            "files@1:glob",
            RiskClass::Read,
            json!({"path": "notes/*.md"}),
        ),
        ("files@1:glob", RiskClass::Read, json!({"path": 5})),
        ("files@1:read", RiskClass::Read, Value::Null),
        ("files@1:read", RiskClass::Read, json!({"path": 5})),
        (
            "files@1:write",
            RiskClass::WriteReversible,
            json!({"path": "/x"}),
        ),
        ("rooms@1:list", RiskClass::Read, Value::Null),
        ("rooms@1:post", RiskClass::WriteReversible, Value::Null),
        ("skills@1:read", RiskClass::Read, Value::Null),
        ("crm@1:update", RiskClass::WriteReversible, Value::Null),
        (
            "plan@1:map",
            RiskClass::WriteReversible,
            json!({"op": "write"}),
        ),
        ("plan@1:create", RiskClass::WriteReversible, Value::Null),
        (
            "memory@1:search",
            RiskClass::Read,
            json!({"sources": ["memory"]}),
        ),
    ];
    for (tool_ref, risk, args) in rows {
        let got = labels(tool_ref, risk, &args, GateMode::Enforce);
        assert!(got.is_empty(), "{tool_ref} {args}");
    }
}

/// A `computer@1:cancel_wake` by agent `A` with `args`, tainted by `taint`.
fn cancel_wake<'a>(args: &'a Value, taint: &'a [String]) -> EvalCtx<'a> {
    EvalCtx {
        tool_ref: "computer@1:cancel_wake",
        arguments: args,
        ..reversible(INTERNAL_COMPUTER_DESTINATION, taint)
    }
}

const ALL_MODES: [GateMode; 3] = [GateMode::Off, GateMode::Shadow, GateMode::Enforce];

#[test]
fn a_tainted_cancel_of_another_agents_wake_asks_in_every_mode() {
    let labels = vec!["web".to_string()];
    let args = json!({"agent_id": "B", "wake_id": "w"});
    let c = cancel_wake(&args, &labels);
    let allow = Decision::allow(STAGE_GRANT, "computer_write");
    for gate in ALL_MODES {
        for vm in ALL_MODES {
            assert!(!is_taint_exempt(gate, vm, &c), "{gate:?} {vm:?}");
            let d = apply_taint_in(gate, vm, &c, allow.clone());
            assert_eq!(d, Decision::ask(STAGE_TAINT, "tainted_input"), "{gate:?}");
        }
    }
    // A malformed agent_id is not the caller's own either.
    let args = json!({"agent_id": null, "wake_id": "w"});
    let c = cancel_wake(&args, &labels);
    assert!(!is_taint_exempt(GateMode::Enforce, GateMode::Enforce, &c));
}

#[test]
fn no_lift_applies_to_a_cancel_of_another_agents_wake() {
    let labels = vec!["web".to_string()];
    let args = json!({"agent_id": "B", "wake_id": "w"});
    let c = EvalCtx {
        host: HOST,
        ..cancel_wake(&args, &labels)
    };
    let e = GateMode::Enforce;
    assert_eq!(lift_room_post(e, &c, taint_ask()), taint_ask());
    assert_eq!(taint_lift_host(e, &c, &taint_ask()), None);
    for facts in [ALLOWLISTED, GRANTED] {
        assert_eq!(lift_approved_host(e, &c, &facts, taint_ask()), taint_ask());
    }
    // A tool call reaches lift_handoff only through lift_room_post (above): lift_handoff itself is
    // applied to agent hand-offs (message, delegate, spawn) alone, which a cancel_wake never is.
}

#[test]
fn a_cancel_of_the_callers_own_wake_keeps_todays_taint_rule() {
    let labels = vec!["web".to_string()];
    let allow = Decision::allow(STAGE_GRANT, "computer_write");
    for args in [
        json!({"wake_id": "w"}),
        json!({"agent_id": "A", "wake_id": "w"}),
    ] {
        let c = cancel_wake(&args, &labels);
        let kept = apply_taint_in(GateMode::Enforce, GateMode::Enforce, &c, allow.clone());
        assert_eq!(kept, allow, "{args}");
        let asked = apply_taint_in(GateMode::Enforce, GateMode::Shadow, &c, allow.clone());
        assert_eq!(asked, Decision::ask(STAGE_TAINT, "tainted_input"), "{args}");
    }
}

#[test]
fn an_untainted_or_approved_cancel_of_another_agents_wake_passes() {
    let args = json!({"agent_id": "B", "wake_id": "w"});
    let allow = Decision::allow(STAGE_GRANT, "computer_write");
    let untainted = cancel_wake(&args, &[]);
    let labels = vec!["web".to_string()];
    let approved = EvalCtx {
        approved: true,
        ..cancel_wake(&args, &labels)
    };
    for gate in ALL_MODES {
        assert_eq!(apply_taint_in(gate, gate, &untainted, allow.clone()), allow);
        assert_eq!(apply_taint_in(gate, gate, &approved, allow.clone()), allow);
    }
}

#[test]
fn a_tainted_list_wakes_naming_another_agent_is_unchanged() {
    let labels = vec!["web".to_string()];
    let args = json!({"agent_id": "B"});
    let list = EvalCtx {
        tool_ref: "computer@1:list_wakes",
        risk: RiskClass::Read,
        ..cancel_wake(&args, &labels)
    };
    let allow = Decision::allow(STAGE_GRANT, "computer_read");
    for gate in ALL_MODES {
        assert_eq!(apply_taint_in(gate, gate, &list, allow.clone()), allow);
    }
}

#[test]
fn labels_to_write_is_empty_outside_enforce() {
    let args = json!({"path": "/shared/a"});
    for mode in [GateMode::Off, GateMode::Shadow] {
        for tool_ref in ["web_fetch@1:fetch", "computer@1:exec", "files@1:read"] {
            let got = labels(tool_ref, RiskClass::Read, &args, mode);
            assert!(got.is_empty(), "{tool_ref} {mode:?}");
        }
    }
}
