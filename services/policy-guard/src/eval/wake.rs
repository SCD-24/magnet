use serde_json::Value;

pub const LIST_WAKES_TOOL_REF: &str = "computer@1:list_wakes";
pub const CANCEL_WAKE_TOOL_REF: &str = "computer@1:cancel_wake";
pub const REASON_WAKE_TARGET_NOT_ALLOWED: &str = "wake_target_not_allowed";

#[must_use]
pub fn is_wake_target_ref(tool_ref: &str) -> bool {
    tool_ref == LIST_WAKES_TOOL_REF || tool_ref == CANCEL_WAKE_TOOL_REF
}

#[must_use]
pub fn other_wake_target<'a>(args: &'a Value, caller: &str) -> Option<Option<&'a str>> {
    let named = args.get("agent_id")?;
    match named.as_str() {
        Some(id) if id == caller => None,
        Some(id) => Some(Some(id)),
        None => Some(None),
    }
}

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
