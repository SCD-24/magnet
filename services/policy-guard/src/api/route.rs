use guard_proto::guard::v1::ActionKind;

pub(super) const STAGE_SUB_AGENT: &str = "hard_rules";
pub(super) const REASON_SUB_AGENT: &str = "sub_agent_action_not_allowed";
pub(super) const STAGE_KIND: &str = "kind";
pub(super) const REASON_KIND: &str = "kind_not_supported";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Route {
    Tool,
    Message,
    Delegate,
    Spawn,
    Refused {
        stage: &'static str,
        reason: &'static str,
    },
}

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
