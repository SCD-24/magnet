use tonic::Status;

use super::convert::client_err;
use super::propose::Call;
use crate::eval::{Decision, STAGE_HARD};

pub(super) const STATUS_ERASURE_PENDING: &str = "erasure_pending";
pub const REASON_ACCOUNT_ERASURE_PENDING: &str = "account_erasure_pending";

pub(super) fn refusal(status: &str) -> Option<Decision> {
    (status == STATUS_ERASURE_PENDING)
        .then(|| Decision::block(STAGE_HARD, REASON_ACCOUNT_ERASURE_PENDING))
}

impl Call<'_> {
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
