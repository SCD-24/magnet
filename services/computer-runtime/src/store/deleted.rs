//! The record of an agent's own VM deletion.

use crate::machine::DeleteReason;

/// One `computer.deleted` event, appended when an agent's own VM row is deleted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VmDeleted {
    /// The deleted VM.
    pub vm_id: String,
    /// Owning user.
    pub user_id: String,
    /// The agent whose own VM it was.
    pub agent_id: String,
    /// Why it was deleted.
    pub reason: DeleteReason,
    /// Unix seconds.
    pub at: i64,
}
