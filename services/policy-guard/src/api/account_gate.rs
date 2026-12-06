//! The account-status rule of a proposal (#1430 E2): while the task's owner has an open account
//! erasure request (`erasure_pending`), every action is refused, so a workflow that is still
//! running cannot keep obtaining Execution Tokens until it is cancelled.
//!
//! Only `erasure_pending` is refused here; every other status (`approved`, `pending`,
//! `suspended`, ...) is decided as before. The status is read from the registry, never cached,
//! and fails closed: a failed read fails the proposal, it never means "approved".

use tonic::Status;

use super::convert::client_err;
use super::propose::Call;
use crate::eval::{Decision, STAGE_HARD};

/// The account status the registry reports for a user with an open erasure request.
pub(super) const STATUS_ERASURE_PENDING: &str = "erasure_pending";
/// Refusal: the task's owner has an open account erasure request.
pub const REASON_ACCOUNT_ERASURE_PENDING: &str = "account_erasure_pending";

/// The refusal for `status`, or `None` when the account may act as far as this rule goes.
pub(super) fn refusal(status: &str) -> Option<Decision> {
    (status == STATUS_ERASURE_PENDING)
        .then(|| Decision::block(STAGE_HARD, REASON_ACCOUNT_ERASURE_PENDING))
}

impl Call<'_> {
    /// BLOCK `account_erasure_pending` (stage `hard_rules`) while the task's owner is in
    /// `erasure_pending`; `None` otherwise. A batch reads the status once for all its actions
    /// (`Prefetched`); a single proposal reads it here. A failed read fails the proposal.
    pub(super) async fn account_gate(&self) -> Result<Option<Decision>, Status> {
        let status = match self.pre {
            Some(pre) => pre.account_status.clone(),
            None => self.d.users.account_status(&self.tp.user_id).await,
        };
        let status = status.map_err(|e| client_err(&e))?;
        Ok(refusal(&status))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_erasure_pending_is_refused() {
        let d = refusal("erasure_pending").unwrap();
        assert_eq!(
            (d.stage.as_str(), d.reason.as_str()),
            ("hard_rules", "account_erasure_pending")
        );
        for other in [
            "approved",
            "pending",
            "rejected",
            "suspended",
            "",
            "Erasure_Pending",
            "erasure_pending ",
        ] {
            assert!(refusal(other).is_none(), "{other:?}");
        }
    }
}
