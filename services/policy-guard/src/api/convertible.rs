//! Whether an approved action can become a standing rule, and the rule's match conditions.
//!
//! `ConvertApprovalToRule` and `ListAgentApprovals` share this, so the list never offers a
//! conversion the guard would refuse for the action's shape.

use serde_json::{json, Value};

use crate::eval::builtin::{is_desktop_start_program, is_install_packages};
use crate::eval::routine_grant::command_action;
use crate::eval::secrets_exec::WITH_SECRET_KEY;
use crate::eval::secrets_send::is_secrets_send;
use crate::eval::{
    parse_destination, INTERNAL_COMPUTER_DESTINATION, INTERNAL_FILES_DESTINATION,
    INTERNAL_MEMORY_DESTINATION, INTERNAL_PLAN_DESTINATION, INTERNAL_ROUTINES_DESTINATION,
    INTERNAL_SECRETS_DESTINATION, INTERNAL_SKILLS_DESTINATION,
};

/// `ConvertApprovalToRule` refusal for package installs; the Platform API relays it as `ruleError`.
pub(super) const INSTALL_NO_RULE: &str =
    "Package installs always need approval; no rule was saved.";
/// `ConvertApprovalToRule` refusal for a program started on the agent's desktop; the rule's
/// conditions could not tell it from a plain `start_program`.
pub(super) const DESKTOP_NO_RULE: &str =
    "Desktop programs always need approval; no rule was saved.";
/// `ConvertApprovalToRule` refusal for a use of a secret ("ask me each time", #45 W5): the user
/// answers for this one use, and a rule on the tool or host would answer for every later one.
pub(super) const SECRET_NO_RULE: &str =
    "Using a secret always needs your approval each time; no rule was saved.";
/// `ConvertApprovalToRule` refusal for an action no rule can match.
pub(super) const NOT_CONVERTIBLE: &str = "not_convertible";

/// Match conditions of the standing rule for an approved action: the tool, plus the destination
/// host for an external destination. The Computer Runtime's `internal:*` destinations have no
/// host, so their rule matches on the tool alone. Agent messages and delegations (`agent:<id>`)
/// have no host either and never convert. Neither do `internal:rooms`, `internal:ask_user` and
/// `internal:work_item`: their writes are hand-offs whose taint ASK only the gate lifts.
pub(super) fn rule_conditions(action: &Value) -> Option<Value> {
    let tool_ref = action.get("tool_ref")?.as_str()?;
    let dest = action.get("destination")?.as_str()?;
    if matches!(
        dest,
        INTERNAL_COMPUTER_DESTINATION
            | INTERNAL_FILES_DESTINATION
            | INTERNAL_ROUTINES_DESTINATION
            | INTERNAL_SKILLS_DESTINATION
            | INTERNAL_SECRETS_DESTINATION
            | INTERNAL_PLAN_DESTINATION
            | INTERNAL_MEMORY_DESTINATION
    ) {
        return Some(json!({"tool_ref": tool_ref}));
    }
    let host = parse_destination(dest, "GET")?.host;
    Some(json!({"tool_ref": tool_ref, "destination_host": host}))
}

/// Whether the call uses one of the user's secrets: a `secrets@1:send`, or a command with a
/// `with_secret` argument (present, whatever its value, so a malformed one is no way round). The
/// action alone cannot tell an "ask me each time" secret from another, so every such approval is
/// refused as a rule: fail closed.
fn names_secret(tool_ref: &str, arguments: &Value) -> bool {
    is_secrets_send(tool_ref)
        || (command_action(tool_ref).is_some()
            && arguments
                .as_object()
                .is_some_and(|o| o.contains_key(WITH_SECRET_KEY)))
}

/// Why the approved `action` cannot become a standing rule; `None` when its shape can. An
/// always-ask approval is refused on top of this by `ConvertApprovalToRule`.
pub(super) fn not_convertible_reason(action: &Value) -> Option<&'static str> {
    let tool_ref = action.get("tool_ref").and_then(Value::as_str);
    if tool_ref.is_some_and(is_install_packages) {
        return Some(INSTALL_NO_RULE);
    }
    let arguments = action.get("arguments").unwrap_or(&Value::Null);
    if tool_ref.is_some_and(|t| is_desktop_start_program(t, arguments)) {
        return Some(DESKTOP_NO_RULE);
    }
    if tool_ref.is_some_and(|t| names_secret(t, arguments)) {
        return Some(SECRET_NO_RULE);
    }
    rule_conditions(action).is_none().then_some(NOT_CONVERTIBLE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AGENT_MESSAGE_TOOL_REF, DELEGATE_TOOL_REF};
    use crate::eval::{
        INTERNAL_ASK_USER_DESTINATION, INTERNAL_ROOMS_DESTINATION, INTERNAL_WORK_ITEM_DESTINATION,
        WORK_ITEM_REFS,
    };

    fn action(tool_ref: &str, destination: &str) -> Value {
        json!({"tool_ref": tool_ref, "destination": destination})
    }

    #[test]
    fn internal_destinations_convert_to_tool_only_conditions() {
        for (tool, dest) in [
            ("computer@1:exec", INTERNAL_COMPUTER_DESTINATION),
            ("files@1:read", INTERNAL_FILES_DESTINATION),
            ("routines@1:list", INTERNAL_ROUTINES_DESTINATION),
            ("skills@1:read", INTERNAL_SKILLS_DESTINATION),
            ("secrets@1:request", INTERNAL_SECRETS_DESTINATION),
            ("plan@1:update", INTERNAL_PLAN_DESTINATION),
            ("memory@1:search", INTERNAL_MEMORY_DESTINATION),
        ] {
            assert_eq!(
                rule_conditions(&action(tool, dest)),
                Some(json!({"tool_ref": tool})),
                "{dest}"
            );
        }
    }

    #[test]
    fn agent_messages_delegations_and_installs_are_not_convertible() {
        let agent = "agent:01ARZ3NDEKTSV4RRFFQ69G5FAV";
        for (tool, dest, why) in [
            (AGENT_MESSAGE_TOOL_REF, agent, NOT_CONVERTIBLE),
            (DELEGATE_TOOL_REF, agent, NOT_CONVERTIBLE),
            (
                "computer@1:install_packages",
                INTERNAL_COMPUTER_DESTINATION,
                INSTALL_NO_RULE,
            ),
        ] {
            assert_eq!(
                not_convertible_reason(&action(tool, dest)),
                Some(why),
                "{tool}"
            );
        }
    }

    /// A room post and a question to the user are hand-offs whose taint ASK only the gate lifts:
    /// like agent messages, their approval never becomes a standing rule.
    #[test]
    fn room_posts_and_user_questions_are_not_convertible() {
        for (tool, dest) in [
            ("rooms@1:post", INTERNAL_ROOMS_DESTINATION),
            ("ask_user@1:ask", INTERNAL_ASK_USER_DESTINATION),
        ] {
            let a = action(tool, dest);
            assert_eq!(rule_conditions(&a), None, "{tool}");
            assert_eq!(not_convertible_reason(&a), Some(NOT_CONVERTIBLE), "{tool}");
        }
    }

    /// A work-item write hands work to other agents and its taint ASK only the gate lifts, as for a
    /// room post: no work-item approval, read or write, becomes a standing rule.
    #[test]
    fn work_item_actions_are_not_convertible() {
        for tool in WORK_ITEM_REFS {
            let a = action(tool, INTERNAL_WORK_ITEM_DESTINATION);
            assert_eq!(rule_conditions(&a), None, "{tool}");
            assert_eq!(not_convertible_reason(&a), Some(NOT_CONVERTIBLE), "{tool}");
        }
    }

    /// #45 W5: a use of a secret is answered for once. A send, and any command with a
    /// `with_secret` argument (whatever its value), never becomes a standing rule; a command
    /// without one converts as before.
    #[test]
    fn a_use_of_a_secret_is_never_convertible() {
        let with = |tool: &str, dest: &str, args: Value| {
            let mut a = action(tool, dest);
            a["arguments"] = args;
            not_convertible_reason(&a)
        };
        let send = json!({"secret": "k", "method": "GET", "url": "https://api.example.com/x"});
        assert_eq!(
            with("secrets@1:send", "https://api.example.com/x", send),
            Some(SECRET_NO_RULE)
        );
        for bad in [json!("k"), json!(7), json!(null), json!(["k"]), json!("")] {
            assert_eq!(
                with(
                    "computer@1:exec",
                    INTERNAL_COMPUTER_DESTINATION,
                    json!({"command": "ls", "with_secret": bad})
                ),
                Some(SECRET_NO_RULE),
                "{bad}"
            );
        }
        assert_eq!(
            with(
                "computer@2:exec",
                INTERNAL_COMPUTER_DESTINATION,
                json!({"command": "ls", "with_secret": "k"})
            ),
            Some(SECRET_NO_RULE)
        );
        assert_eq!(
            with(
                "computer@1:exec",
                INTERNAL_COMPUTER_DESTINATION,
                json!({"command": "ls"})
            ),
            None
        );
    }

    #[test]
    fn only_boolean_true_desktop_start_is_refused() {
        let with = |args: Value| {
            let mut a = action("computer@1:start_program", INTERNAL_COMPUTER_DESTINATION);
            a["arguments"] = args;
            not_convertible_reason(&a)
        };
        assert_eq!(with(json!({"desktop": true})), Some(DESKTOP_NO_RULE));
        for args in [
            json!({"desktop": false}),
            json!({"desktop": "true"}),
            json!({"desktop": 1}),
            json!({"command": "xterm"}),
            Value::Null,
        ] {
            assert_eq!(with(args.clone()), None, "{args}");
        }
        let other = action("computer@1:exec", INTERNAL_COMPUTER_DESTINATION);
        assert_eq!(not_convertible_reason(&other), None);
    }

    #[test]
    fn web_fetch_is_convertible_on_its_host() {
        let a = action("web_fetch@1:fetch", "https://example.com/page");
        assert_eq!(not_convertible_reason(&a), None);
        assert_eq!(
            rule_conditions(&a),
            Some(json!({"tool_ref": "web_fetch@1:fetch", "destination_host": "example.com"}))
        );
    }
}
