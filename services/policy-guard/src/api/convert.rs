//! Mapping between internal types and the wire/Status types.

use guard_proto::guard::v1::{ActionOutcome, Outcome as PbOutcome};
use tonic::Status;

use crate::clients::ClientError;
use crate::eval::{Outcome, RiskClass};
use crate::store::DecisionRow;

/// Length of a ULID string.
const ULID_LEN: usize = 26;
/// Crockford base32 alphabet used by ULIDs (as accepted by the database domain).
const ULID_ALPHABET: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// The system user id: server-side catalogue context only. It must never come from a request.
pub const SYSTEM_USER_ID: &str = "00000000000000000000000000";

/// True when `s` is a canonical ULID.
pub fn is_ulid(s: &str) -> bool {
    s.len() == ULID_LEN && s.chars().all(|c| ULID_ALPHABET.contains(c))
}

/// True when `s` is a ULID usable as a request-supplied user id (the system user id is not).
pub fn is_user_id(s: &str) -> bool {
    is_ulid(s) && s != SYSTEM_USER_ID
}

/// A fresh ULID string.
pub fn new_ulid() -> String {
    ulid::Ulid::generate().to_string()
}

/// Status for a database failure (details are logged, never returned).
pub fn store_err(e: &sqlx::Error) -> Status {
    tracing::error!(error = %e, "store error");
    Status::unavailable("store_unavailable")
}

/// Status for a dependency failure that is not a BLOCK.
pub fn client_err(e: &ClientError) -> Status {
    match e {
        e if e.is_unavailable() => Status::unavailable("dependency_unavailable"),
        _ => Status::internal("dependency_error"),
    }
}

/// Stable message of the `InvalidArgument` status returned when the connector rejected the
/// arguments of an `ALLOWed` tool call. Callers tell it from `request_id_conflict` and the other
/// `InvalidArgument` codes by this text.
pub const INVALID_TOOL_ARGUMENTS: &str = "invalid_tool_arguments";

/// Status for a failed dispatch of an `ALLOWed` tool call to the executor. Arguments the
/// connector rejected are the caller's mistake (`InvalidArgument`, no retry helps); every other
/// failure is a dependency failure as in [`client_err`].
pub fn dispatch_err(e: &ClientError) -> Status {
    match e {
        ClientError::Invalid => Status::invalid_argument(INVALID_TOOL_ARGUMENTS),
        _ => client_err(e),
    }
}

/// Wire outcome of an evaluation outcome.
pub fn pb_outcome(o: Outcome) -> PbOutcome {
    match o {
        Outcome::Allow => PbOutcome::Allow,
        Outcome::Ask => PbOutcome::Ask,
        Outcome::Block => PbOutcome::Block,
    }
}

/// Stored outcome string of an evaluation outcome.
pub fn outcome_str(o: Outcome) -> &'static str {
    match o {
        Outcome::Allow => "allow",
        Outcome::Ask => "ask",
        Outcome::Block => "block",
    }
}

/// Stored risk class name.
pub fn risk_name(r: Option<RiskClass>) -> &'static str {
    match r {
        Some(RiskClass::Read) => "read",
        Some(RiskClass::WriteReversible) => "write_reversible",
        Some(RiskClass::WriteIrreversible) => "write_irreversible",
        Some(RiskClass::Spend) => "spend",
        None => "unknown",
    }
}

/// Builds an outcome with no result bytes.
pub fn action_outcome(
    decision_id: &str,
    outcome: PbOutcome,
    (stage, reason): (&str, &str),
    approval_id: &str,
) -> ActionOutcome {
    ActionOutcome {
        decision_id: decision_id.to_string(),
        outcome: outcome as i32,
        stage: stage.to_string(),
        reason: reason.to_string(),
        approval_id: approval_id.to_string(),
        result: Vec::new(),
        execution_token: String::new(),
        replayed: false,
    }
}

/// A BLOCK that could not be persisted (no decision id).
pub fn unrecorded_block(stage: &str, reason: &str) -> ActionOutcome {
    action_outcome("", PbOutcome::Block, (stage, reason), "")
}

/// Replays a recorded decision.
pub fn from_row(row: &DecisionRow, approval_id: &str) -> ActionOutcome {
    let outcome = match row.outcome.as_str() {
        "allow" => PbOutcome::Allow,
        "ask" => PbOutcome::Ask,
        _ => PbOutcome::Block,
    };
    action_outcome(&row.id, outcome, (&row.stage, &row.reason), approval_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tonic::Code;

    #[test]
    fn q4_is_user_id_rejects_the_system_user_id() {
        assert!(!is_user_id(SYSTEM_USER_ID));
        assert!(is_user_id("01ARZ3NDEKTSV4RRFFQ69G5FAV"));
        assert!(!is_user_id("not-a-ulid"));
        // The shared ULID check (agent ids) is unchanged.
        assert!(is_ulid(SYSTEM_USER_ID));
    }

    #[test]
    fn ulid_text_form_round_trips_and_new_ulids_are_canonical() {
        let fixed = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
        let parsed = ulid::Ulid::from_string(fixed).unwrap();
        assert_eq!(parsed.to_string(), fixed);
        assert_eq!(parsed.0, 0x0156_3e3a_b5d3_d676_4c61_efb9_9302_bd5b);
        assert_eq!(parsed.timestamp_ms(), 1_469_922_850_259);
        let lower = ulid::Ulid::from_string(&fixed.to_ascii_lowercase()).unwrap();
        assert_eq!(lower.to_string(), fixed);
        let later = ulid::Ulid::from_string("01ARZ3NDEKTSV4RRFFQ69G5FAW").unwrap();
        assert!(parsed < later && fixed < "01ARZ3NDEKTSV4RRFFQ69G5FAW");
        assert!(is_ulid(&new_ulid()));
    }

    #[test]
    fn connector_rejection_is_an_invalid_argument_with_a_stable_code() {
        let s = dispatch_err(&ClientError::Invalid);
        assert_eq!(s.code(), Code::InvalidArgument);
        assert_eq!(s.message(), INVALID_TOOL_ARGUMENTS);
        assert_ne!(s.message(), "request_id_conflict");
    }

    #[test]
    fn other_dispatch_failures_stay_dependency_errors() {
        let down = dispatch_err(&ClientError::Unavailable("boom".into()));
        assert_eq!(down.code(), Code::Unavailable);
        assert_eq!(down.message(), "dependency_unavailable");
        let missing = dispatch_err(&ClientError::NotFound);
        assert_eq!(missing.code(), Code::Internal);
        assert_eq!(missing.message(), "dependency_error");
    }

    #[test]
    fn non_dispatch_invalid_still_maps_to_dependency_error() {
        let s = client_err(&ClientError::Invalid);
        assert_eq!(s.code(), Code::Internal);
        assert_eq!(s.message(), "dependency_error");
    }
}
