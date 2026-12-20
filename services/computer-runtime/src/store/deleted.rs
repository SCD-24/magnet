use crate::machine::DeleteReason;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VmDeleted {
    pub vm_id: String,
    pub user_id: String,
    pub agent_id: String,
    pub reason: DeleteReason,
    pub at: i64,
}
