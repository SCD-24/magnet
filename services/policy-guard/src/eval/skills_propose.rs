//! The attended-task check on `skills@1:propose`: only a task the user started and still attends
//! may propose a skill.

use super::{Decision, STAGE_HARD};
use crate::store::TaskPrincipal;

/// Tool ref of the skill-proposal action.
const SKILLS_PROPOSE_TOOL_REF: &str = "skills@1:propose";
/// Reason of a skill proposal blocked because no user started and attends the task.
const REASON_NEEDS_ATTENDED_TASK: &str = "skill_proposal_needs_attended_task";

/// BLOCK for `skills@1:propose` unless the task was typed by the user (`requested_by = user`), no
/// routine created it, it took no agent-message hop and no delegation. `unattended` only tightens.
/// Every other tool ref, `skills@1:read` included, returns `None`.
#[must_use]
pub fn skills_propose_check(
    tp: &TaskPrincipal,
    tool_ref: &str,
    unattended: bool,
) -> Option<Decision> {
    if tool_ref != SKILLS_PROPOSE_TOOL_REF {
        return None;
    }
    let attended = !unattended
        && tp.requested_by.as_deref() == Some("user")
        && tp.routine_id.is_none()
        && tp.hop == 0
        && tp.delegation_depth == 0;
    (!attended).then(|| Decision::block(STAGE_HARD, REASON_NEEDS_ATTENDED_TASK))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::super::{
        evaluate, AgentMode, EvalCtx, Grant, GrantMode, JudgeResult, Outcome, RiskClass,
        INTERNAL_SKILLS_DESTINATION,
    };
    use super::*;

    fn user_task() -> TaskPrincipal {
        TaskPrincipal {
            user_id: "USER".to_string(),
            owner_agent_id: Some("AGENT".to_string()),
            mode: "normal".to_string(),
            definition_version: Some(1),
            goal: None,
            hop: 0,
            delegation_depth: 0,
            requested_by: Some("user".to_string()),
            routine_id: None,
            inherited_taint: vec![],
            goal_author: None,
            unattended: false,
        }
    }

    #[test]
    fn a_user_started_task_may_propose() {
        assert_eq!(
            skills_propose_check(&user_task(), SKILLS_PROPOSE_TOOL_REF, false),
            None
        );
    }

    #[test]
    fn a_proposal_from_any_other_task_is_blocked() {
        let routine = TaskPrincipal {
            routine_id: Some("ROUTINE".to_string()),
            ..user_task()
        };
        let scheduler = TaskPrincipal {
            requested_by: Some("scheduler".to_string()),
            ..user_task()
        };
        let agent = TaskPrincipal {
            requested_by: Some("agent:OTHER".to_string()),
            ..user_task()
        };
        let unset = TaskPrincipal {
            requested_by: None,
            ..user_task()
        };
        let hop = TaskPrincipal {
            hop: 1,
            ..user_task()
        };
        let delegated = TaskPrincipal {
            delegation_depth: 1,
            ..user_task()
        };
        let blocked = Some(Decision::block(
            "hard_rules",
            "skill_proposal_needs_attended_task",
        ));
        for (name, tp) in [
            ("routine", routine),
            ("scheduler", scheduler),
            ("agent", agent),
            ("unset", unset),
            ("hop", hop),
            ("delegated", delegated),
        ] {
            assert_eq!(
                skills_propose_check(&tp, SKILLS_PROPOSE_TOOL_REF, false),
                blocked,
                "{name}"
            );
        }
        assert_eq!(
            skills_propose_check(&user_task(), SKILLS_PROPOSE_TOOL_REF, true),
            blocked,
            "unattended"
        );
    }

    #[test]
    fn other_tools_are_unchanged() {
        let routine = TaskPrincipal {
            routine_id: Some("ROUTINE".to_string()),
            ..user_task()
        };
        for tool_ref in ["skills@1:read", "files@1:read"] {
            assert_eq!(
                skills_propose_check(&routine, tool_ref, true),
                None,
                "{tool_ref}"
            );
        }
    }

    #[test]
    fn a_tainted_proposal_skips_the_judge_and_the_taint_ask() {
        let args = json!({});
        let g = Grant {
            mode: GrantMode::Allow,
            limits: serde_json::Value::Null,
            actions: Some(crate::eval::every_test_actions()),
        };
        let domains = vec![INTERNAL_SKILLS_DESTINATION.to_string()];
        let taint = vec!["web".to_string()];
        let ctx = EvalCtx {
            agent_id: "AGENT",
            tool_ref: SKILLS_PROPOSE_TOOL_REF,
            destination: INTERNAL_SKILLS_DESTINATION,
            host: None,
            arguments: &args,
            taint: &taint,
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
        for judge in [
            JudgeResult::Ask,
            JudgeResult::Unavailable,
            JudgeResult::Block,
        ] {
            let d = evaluate(&ctx, judge);
            assert_eq!(
                (d.outcome, d.reason.as_str()),
                (Outcome::Allow, "skills_propose"),
                "{judge:?}"
            );
        }
    }
}
