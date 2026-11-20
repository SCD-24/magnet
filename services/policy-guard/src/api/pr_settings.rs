//! `GetPrApproval` and `SetPrApproval`: the user's choices for opening and merging a pull request.
//! The acting user, and whether they passed the step-up, come only from the OIDC token the guard
//! validates itself; the gRPC caller (the Platform API) is merely allowed to relay it. Choosing
//! `auto` to open removes a question, so it needs the step-up that turning skip-all on needs.

use guard_proto::guard::v1::{
    GetPrApprovalRequest, PrApproval as WirePrApproval, PrChoice as WireChoice,
    SetPrApprovalRequest,
};
use tonic::Status;

use super::approval::authenticate;
use super::convert::store_err;
use super::pr_settings_audit::record_change;
use super::Deps;
use crate::eval::pr::PrChoice;
use crate::store::{self, PrApproval, Store};

/// What a request does to one choice: `None` leaves it, `Some(None)` clears it, `Some(Some(c))`
/// sets it.
type Edit = Option<Option<PrChoice>>;

/// The wire value of a stored choice; unset is `PR_CHOICE_UNSPECIFIED`.
fn to_wire(choice: Option<PrChoice>) -> i32 {
    match choice {
        None => WireChoice::Unspecified,
        Some(PrChoice::Ask) => WireChoice::Ask,
        Some(PrChoice::Auto) => WireChoice::Auto,
    }
    .into()
}

/// The wire answer for `stored`. A merge always asks, so a merge value other than `ask` reads as
/// unset.
fn to_answer(stored: PrApproval) -> WirePrApproval {
    WirePrApproval {
        open_pr: to_wire(stored.open_pr),
        merge_pr: to_wire(stored.merge_pr.filter(|c| *c == PrChoice::Ask)),
    }
}

/// One choice of a request: the value set and whether it is cleared.
fn edit_of(set: Option<i32>, clear: bool) -> Result<Edit, Status> {
    let Some(raw) = set else {
        return Ok(clear.then_some(None));
    };
    if clear {
        return Err(Status::invalid_argument("pr_choice_set_and_cleared"));
    }
    match WireChoice::try_from(raw) {
        Ok(WireChoice::Ask) => Ok(Some(Some(PrChoice::Ask))),
        Ok(WireChoice::Auto) => Ok(Some(Some(PrChoice::Auto))),
        _ => Err(Status::invalid_argument("pr_choice_invalid")),
    }
}

/// The edits of a request as `(open_pr, merge_pr)`, refused when empty, contradictory, or an
/// automatic merge.
fn edits_of(req: &SetPrApprovalRequest) -> Result<(Edit, Edit), Status> {
    let open = edit_of(req.open_pr, req.clear_open_pr)?;
    let merge = edit_of(req.merge_pr, req.clear_merge_pr)?;
    if merge == Some(Some(PrChoice::Auto)) {
        return Err(Status::invalid_argument("pr_merge_auto_unavailable"));
    }
    if open.is_none() && merge.is_none() {
        return Err(Status::invalid_argument("pr_approval_nothing_to_change"));
    }
    Ok((open, merge))
}

/// Applies the edits to the user's stored choices, appends the audit event and returns the choices
/// read back, all in one transaction. A request that changes nothing writes nothing.
async fn change_pr_approval(
    d: &Deps,
    user_id: &str,
    (open, merge): (Edit, Edit),
) -> Result<PrApproval, sqlx::Error> {
    let mut tx = d.store.begin(user_id).await?;
    store::lock_request(&mut tx, &format!("pr_approval:{user_id}")).await?;
    let before = Store::pr_approval_in(&mut tx, user_id).await?;
    let after = PrApproval {
        open_pr: open.unwrap_or(before.open_pr),
        merge_pr: merge.unwrap_or(before.merge_pr),
    };
    if after == before {
        tx.rollback().await?;
        return Ok(before);
    }
    Store::set_pr_approval(&mut tx, user_id, after).await?;
    record_change(&mut tx, user_id, before, after).await?;
    let stored = Store::pr_approval_in(&mut tx, user_id).await?;
    tx.commit().await?;
    Ok(stored)
}

/// Sets or clears the user's choices. `auto` to open needs the step-up; `ask` and clearing need
/// none; an automatic merge is refused.
pub async fn set_pr_approval(
    d: &Deps,
    req: SetPrApprovalRequest,
) -> Result<WirePrApproval, Status> {
    let edits = edits_of(&req)?;
    let actor = authenticate(d, &req.user_oidc_token).await?;
    if edits.0 == Some(Some(PrChoice::Auto)) && !actor.step_up {
        return Err(Status::failed_precondition("step_up_required"));
    }
    let stored = change_pr_approval(d, &actor.user_id, edits).await;
    Ok(to_answer(stored.map_err(|e| store_err(&e))?))
}

/// Reads the user's choices; a choice never set is `PR_CHOICE_UNSPECIFIED`.
pub async fn get_pr_approval(
    d: &Deps,
    req: GetPrApprovalRequest,
) -> Result<WirePrApproval, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    let found = d.store.pr_approval(&actor.user_id).await;
    Ok(to_answer(found.map_err(|e| store_err(&e))?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stored_merge_other_than_ask_reads_as_unset() {
        let stored = PrApproval {
            open_pr: Some(PrChoice::Auto),
            merge_pr: Some(PrChoice::Auto),
        };
        let answer = to_answer(stored);
        assert_eq!(answer.open_pr, WireChoice::Auto as i32);
        assert_eq!(answer.merge_pr, WireChoice::Unspecified as i32);
        let asked = PrApproval {
            open_pr: None,
            merge_pr: Some(PrChoice::Ask),
        };
        assert_eq!(to_answer(asked).merge_pr, WireChoice::Ask as i32);
    }
}
