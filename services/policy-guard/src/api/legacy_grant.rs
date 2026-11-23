//! Counting the decisions that met a legacy grant (#804 I1): a grant whose `actions` list is NULL
//! covers every action of its tool, for the length of the rollout. The count tells when NULL can
//! become deny (fail-closed): when it stays at zero for a release, nothing relies on it.

use std::sync::atomic::{AtomicU64, Ordering};

use crate::eval::{Grant, GrantMode};

static NULL_ACTION_DECISIONS: AtomicU64 = AtomicU64::new(0);

/// Decisions since the process started that were made against a non-deny grant without an action
/// list.
#[must_use]
pub fn null_action_decisions() -> u64 {
    NULL_ACTION_DECISIONS.load(Ordering::Relaxed)
}

/// Counts and logs one decision about `tool_ref` of `agent_id` if `grant` is a legacy grant that
/// covers every action. A deny grant never reaches the action check, so it is not counted.
pub(super) fn note(grant: Option<&Grant>, agent_id: &str, tool_ref: &str) {
    let Some(g) = grant else { return };
    if g.actions.is_some() || g.mode == GrantMode::Deny {
        return;
    }
    let total = NULL_ACTION_DECISIONS.fetch_add(1, Ordering::Relaxed) + 1;
    tracing::debug!(
        agent_id,
        tool_ref,
        total,
        "grant_actions_null: legacy grant allows every action"
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(mode: GrantMode, actions: Option<Vec<String>>) -> Grant {
        Grant {
            mode,
            limits: serde_json::Value::Null,
            actions,
        }
    }

    #[test]
    fn only_a_non_deny_grant_without_an_action_list_counts() {
        let before = null_action_decisions();
        note(None, "A", "t@1:x");
        note(Some(&grant(GrantMode::Allow, Some(vec![]))), "A", "t@1:x");
        note(Some(&grant(GrantMode::Deny, None)), "A", "t@1:x");
        assert_eq!(null_action_decisions(), before);
        note(Some(&grant(GrantMode::Allow, None)), "A", "t@1:x");
        note(Some(&grant(GrantMode::Approve, None)), "A", "t@1:x");
        assert!(null_action_decisions() >= before + 2);
    }
}
