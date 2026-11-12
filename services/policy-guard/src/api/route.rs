//! Which evaluation a proposal's action kind goes to. Kept pure (no lookups) so the refusals it
//! makes hold whatever the dependencies answer: a sub-agent never messages or delegates, and the
//! runtime-only kinds are evaluated on the single-proposal path alone, where the caller is checked
//! to be the agent runtime (a batch comes from the agent itself).

use guard_proto::guard::v1::ActionKind;

/// Stage of the block on an action kind a sub-agent's task may not propose.
pub(super) const STAGE_SUB_AGENT: &str = "hard_rules";
/// Reason of that block.
pub(super) const REASON_SUB_AGENT: &str = "sub_agent_action_not_allowed";
/// Stage of the block on an action kind that is not evaluated on this path.
pub(super) const STAGE_KIND: &str = "kind";
/// Reason of that block.
pub(super) const REASON_KIND: &str = "kind_not_supported";

/// The evaluation of one proposal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Route {
    /// A tool call: the staged evaluation.
    Tool,
    /// A message to another agent.
    Message,
    /// A delegation to another agent.
    Delegate,
    /// The creation of a sub-agent.
    Spawn,
    /// A BLOCK at `stage` with `reason`, made without consulting anything.
    Refused {
        /// Stage of the block.
        stage: &'static str,
        /// Reason of the block.
        reason: &'static str,
    },
}

/// Routes action `kind`. `is_sub_agent` marks a proposal from a sub-agent's task; `single` marks
/// the single-proposal path (`ProposeAction`), the only one whose caller is checked to be the
/// agent runtime. A sub-agent may spawn (within the depth limit) but never message or delegate.
pub(super) fn route(kind: i32, is_sub_agent: bool, single: bool) -> Route {
    let is = |k: ActionKind| kind == k as i32;
    if is(ActionKind::ToolCall) {
        return Route::Tool;
    }
    if single && is(ActionKind::SpawnSubagent) {
        return Route::Spawn;
    }
    if is_sub_agent {
        return Route::Refused {
            stage: STAGE_SUB_AGENT,
            reason: REASON_SUB_AGENT,
        };
    }
    if single && is(ActionKind::Message) {
        return Route::Message;
    }
    if single && is(ActionKind::Delegate) {
        return Route::Delegate;
    }
    Route::Refused {
        stage: STAGE_KIND,
        reason: REASON_KIND,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SUB_AGENT_REFUSED: Route = Route::Refused {
        stage: "hard_rules",
        reason: "sub_agent_action_not_allowed",
    };
    const KIND_REFUSED: Route = Route::Refused {
        stage: "kind",
        reason: "kind_not_supported",
    };

    #[test]
    fn a_sub_agent_never_messages_or_delegates_on_either_path() {
        for kind in [ActionKind::Message, ActionKind::Delegate] {
            for single in [true, false] {
                let got = route(kind as i32, true, single);
                assert_eq!(got, SUB_AGENT_REFUSED, "{kind:?} single={single}");
            }
        }
    }

    #[test]
    fn a_batch_never_evaluates_a_runtime_only_kind() {
        let runtime_only = [
            ActionKind::Message,
            ActionKind::Delegate,
            ActionKind::SpawnSubagent,
        ];
        for kind in runtime_only {
            assert_eq!(route(kind as i32, false, false), KIND_REFUSED, "{kind:?}");
            let got = route(kind as i32, true, false);
            assert_eq!(got, SUB_AGENT_REFUSED, "{kind:?}");
        }
    }

    #[test]
    fn an_ordinary_task_is_routed_by_kind_on_the_single_path() {
        let routed = [
            (ActionKind::Message, Route::Message),
            (ActionKind::Delegate, Route::Delegate),
            (ActionKind::SpawnSubagent, Route::Spawn),
            (ActionKind::ToolCall, Route::Tool),
        ];
        for (kind, want) in routed {
            assert_eq!(route(kind as i32, false, true), want, "{kind:?}");
        }
    }

    #[test]
    fn a_sub_agent_still_calls_tools_and_spawns_on_the_single_path() {
        for single in [true, false] {
            assert_eq!(
                route(ActionKind::ToolCall as i32, true, single),
                Route::Tool
            );
            assert_eq!(
                route(ActionKind::ToolCall as i32, false, single),
                Route::Tool
            );
        }
        let got = route(ActionKind::SpawnSubagent as i32, true, true);
        assert_eq!(got, Route::Spawn);
    }

    #[test]
    fn any_other_kind_is_refused() {
        let other = ActionKind::Unspecified as i32;
        for single in [true, false] {
            assert_eq!(route(other, false, single), KIND_REFUSED);
            assert_eq!(route(other, true, single), SUB_AGENT_REFUSED);
        }
    }
}
