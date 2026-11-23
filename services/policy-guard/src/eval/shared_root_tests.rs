//! Tests of the shared-root label: a `files@1:edit` of a '/'-path is labelled as a read of one,
//! and the label changes no decision of an edit or a write.

use serde_json::{json, Value};

use super::taint::TAINT_LABEL_WEB;
use super::*;

const MODES: [GateMode; 3] = [GateMode::Off, GateMode::Shadow, GateMode::Enforce];
const EDIT: &str = "files@1:edit";
const WRITE: &str = "files@1:write";

fn edit_labels(args: &Value, mode: GateMode) -> Vec<String> {
    labels_to_write(EDIT, RiskClass::WriteReversible, args, mode)
}

#[test]
fn a_shared_root_edit_is_labelled_as_a_shared_root_read_in_every_mode() {
    let args = json!({"path": "/page.txt", "old_string": "x", "new_string": "y"});
    let read = json!({"path": "/page.txt"});
    for mode in MODES {
        let want = labels_to_write("files@1:read", RiskClass::Read, &read, mode);
        assert_eq!(edit_labels(&args, mode), want, "{mode:?}");
    }
    let enforced = edit_labels(&args, GateMode::Enforce);
    assert_eq!(enforced, vec![TAINT_LABEL_WEB.to_string()]);
}

#[test]
fn an_own_folder_or_pathless_edit_is_not_labelled() {
    for args in [
        json!({"path": "notes/a.txt", "old_string": "x"}),
        json!({"path": 5}),
        json!({"old_string": "x"}),
        Value::Null,
    ] {
        assert!(edit_labels(&args, GateMode::Enforce).is_empty(), "{args}");
    }
}

/// The decision of `tool_ref` on `path` with `taint`, through the stages and the judge.
fn decide(gate: GateMode, tool_ref: &str, path: &str, taint: &[String]) -> Decision {
    let args = json!({"path": path, "old_string": "x", "new_string": "y"});
    let domains = vec![INTERNAL_FILES_DESTINATION.to_string()];
    let g = Grant {
        mode: GrantMode::Allow,
        limits: Value::Null,
        actions: Some(crate::eval::every_test_actions()),
    };
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref,
        destination: INTERNAL_FILES_DESTINATION,
        host: None,
        arguments: &args,
        taint,
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteReversible,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: Some(&g),
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    };
    match run_stages(gate, gate, &ctx) {
        Stage::Done(d) => d,
        Stage::NeedsJudge(base) => finish(gate, gate, &ctx, base, JudgeResult::Allow),
    }
}

#[test]
fn a_shared_root_edit_or_write_decides_as_an_own_folder_one_tainted_or_not() {
    let web = [TAINT_LABEL_WEB.to_string()];
    for gate in MODES {
        for tool_ref in [EDIT, WRITE] {
            for taint in [&[][..], &web[..]] {
                let shared = decide(gate, tool_ref, "/page.txt", taint);
                assert_eq!(shared, decide(gate, tool_ref, "page.txt", taint));
                assert_eq!(shared.outcome, Outcome::Allow, "{gate:?} {tool_ref}");
            }
        }
    }
}
