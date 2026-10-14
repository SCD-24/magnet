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

/// True when `s` is a canonical ULID.
pub fn is_ulid(s: &str) -> bool {
    s.len() == ULID_LEN && s.chars().all(|c| ULID_ALPHABET.contains(c))
}

/// A fresh ULID string.
pub fn new_ulid() -> String {
    ulid::Ulid::new().to_string()
}

/// Status for a database failure (details are logged, never returned).
pub fn store_err(e: &sqlx::Error) -> Status {
    tracing::error!(error = %e, "store error");
    Status::unavailable("store_unavailable")
}

/// Status for a dependency failure that is not a BLOCK.
pub fn client_err(e: &ClientError) -> Status {
    match e {
        ClientError::Unavailable(_) => Status::unavailable("dependency_unavailable"),
        _ => Status::internal("dependency_error"),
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
