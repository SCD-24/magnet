//! The audit event of a change to the user's pull-request approval choices. It records the stored
//! values before and after and the user who changed them, never a token or any other secret.

use serde_json::{json, Value};

use super::convert::new_ulid;
use crate::eval::pr::PrChoice;
use crate::store::{self, PrApproval, Tx};

/// Event noting a change of the user's pull-request approval choices.
const EVENT_PR_APPROVAL: &str = "policy.pr_approval_changed";

/// The text of a choice as stored; `Null` when unset.
fn text(choice: Option<PrChoice>) -> Value {
    match choice {
        None => Value::Null,
        Some(PrChoice::Ask) => json!("ask"),
        Some(PrChoice::Auto) => json!("auto"),
    }
}

/// The payload of the event for a change from `before` to `after` made by `user_id`.
fn payload(user_id: &str, before: PrApproval, after: PrApproval) -> Value {
    json!({
        "open_pr": {"from": text(before.open_pr), "to": text(after.open_pr)},
        "merge_pr": {"from": text(before.merge_pr), "to": text(after.merge_pr)},
        "changed_by": user_id,
    })
}

/// Appends the `policy.pr_approval_changed` event in `tx`, the transaction of the change.
pub async fn record_change(
    tx: &mut Tx,
    user_id: &str,
    before: PrApproval,
    after: PrApproval,
) -> Result<(), sqlx::Error> {
    let ids = (&*new_ulid(), user_id, None);
    let body = payload(user_id, before, after);
    store::insert_user_event(tx, ids, EVENT_PR_APPROVAL, &body).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_payload_names_both_sides_of_each_choice_and_no_secret() {
        let before = PrApproval {
            open_pr: Some(PrChoice::Ask),
            merge_pr: None,
        };
        let after = PrApproval {
            open_pr: Some(PrChoice::Auto),
            merge_pr: Some(PrChoice::Ask),
        };
        let expected = json!({
            "open_pr": {"from": "ask", "to": "auto"},
            "merge_pr": {"from": null, "to": "ask"},
            "changed_by": "u1",
        });
        assert_eq!(payload("u1", before, after), expected);
    }
}
