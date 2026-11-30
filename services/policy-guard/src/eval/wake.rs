//! The wake target of `computer` `list_wakes` and `cancel_wake`: an optional `agent_id` argument
//! names the agent whose pending wakes are listed or cancelled. Absent, or equal to the caller, it
//! means the caller's own wakes. Naming another agent is allowed only where the caller may delegate
//! to it ([`super::room_delegate::may_delegate_to`]); the Guard is the only check, because the
//! Computer Runtime runs whatever the action hash binds.

use serde_json::Value;

/// Ref of the `computer` action that lists pending wakes.
pub const LIST_WAKES_TOOL_REF: &str = "computer@1:list_wakes";
/// Ref of the `computer` action that cancels a pending wake.
pub const CANCEL_WAKE_TOOL_REF: &str = "computer@1:cancel_wake";
/// Refusal: the call names an agent whose wakes the caller may not list or cancel. The same for an
/// agent id that does not exist, so the reason is no existence oracle.
pub const REASON_WAKE_TARGET_NOT_ALLOWED: &str = "wake_target_not_allowed";

/// Whether `tool_ref` is exactly one of the two wake refs that take an `agent_id`.
#[must_use]
pub fn is_wake_target_ref(tool_ref: &str) -> bool {
    tool_ref == LIST_WAKES_TOOL_REF || tool_ref == CANCEL_WAKE_TOOL_REF
}

/// The other agent `args` names, for a caller `caller`: `None` when `agent_id` is absent or equals
/// the caller; `Some(Some(id))` for another agent's id; `Some(None)` when `agent_id` is present but
/// not a string (`null` included), which is never the caller's own wakes.
#[must_use]
pub fn other_wake_target<'a>(args: &'a Value, caller: &str) -> Option<Option<&'a str>> {
    let named = args.get("agent_id")?;
    match named.as_str() {
        Some(id) if id == caller => None,
        Some(id) => Some(Some(id)),
        None => Some(None),
    }
}

/// Whether the call is a `cancel_wake` naming an agent other than the caller: such a call is not
/// taint-exempt ([`super::taint`]).
#[must_use]
pub fn cancels_other_agents_wake(tool_ref: &str, args: &Value, caller: &str) -> bool {
    tool_ref == CANCEL_WAKE_TOOL_REF && other_wake_target(args, caller).is_some()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn absent_or_own_agent_id_is_the_callers_own_wakes() {
        assert_eq!(other_wake_target(&json!({}), "A"), None);
        assert_eq!(other_wake_target(&json!({"wake_id": "w"}), "A"), None);
        assert_eq!(other_wake_target(&json!({"agent_id": "A"}), "A"), None);
        assert_eq!(other_wake_target(&Value::Null, "A"), None);
    }

    #[test]
    fn another_or_malformed_agent_id_is_another_target() {
        assert_eq!(
            other_wake_target(&json!({"agent_id": "B"}), "A"),
            Some(Some("B"))
        );
        for bad in [json!(null), json!(1), json!(["A"]), json!({"id": "A"})] {
            let args = json!({ "agent_id": bad });
            assert_eq!(other_wake_target(&args, "A"), Some(None), "{args}");
        }
    }

    #[test]
    fn only_the_exact_refs_take_a_target() {
        assert!(is_wake_target_ref(LIST_WAKES_TOOL_REF));
        assert!(is_wake_target_ref(CANCEL_WAKE_TOOL_REF));
        for other in [
            "computer@2:cancel_wake",
            "computer@1:wake_when",
            "computer@1:cancel_wakes",
            "x.computer@1:list_wakes",
        ] {
            assert!(!is_wake_target_ref(other), "{other}");
        }
    }

    #[test]
    fn only_a_cancel_of_another_agents_wake_is_flagged() {
        let other = json!({"agent_id": "B", "wake_id": "w"});
        assert!(cancels_other_agents_wake(CANCEL_WAKE_TOOL_REF, &other, "A"));
        assert!(!cancels_other_agents_wake(LIST_WAKES_TOOL_REF, &other, "A"));
        let own = json!({"agent_id": "A", "wake_id": "w"});
        assert!(!cancels_other_agents_wake(CANCEL_WAKE_TOOL_REF, &own, "A"));
        let bare = json!({"wake_id": "w"});
        assert!(!cancels_other_agents_wake(CANCEL_WAKE_TOOL_REF, &bare, "A"));
    }
}
