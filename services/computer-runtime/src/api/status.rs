use guard_proto::computer::v1::ControlLock;

use crate::config::{ETA_COLD_SECS, ETA_RESTORE_SECS, ETA_RESUME_SECS};
use crate::control::ControlState;
use crate::machine::RestorePath;
use crate::store::VmRow;

#[must_use]
pub fn lock_of(state: ControlState) -> ControlLock {
    match state {
        ControlState::Agent => ControlLock::Agent,
        ControlState::User => ControlLock::User,
        ControlState::HandoffPending => ControlLock::HandoffPending,
        ControlState::Requested => ControlLock::Requested,
    }
}

#[must_use]
pub fn eta_seconds(row: &VmRow) -> i32 {
    match RestorePath::of(Some(row.state)) {
        RestorePath::None => 0,
        RestorePath::Resume => ETA_RESUME_SECS,
        RestorePath::Restore => ETA_RESTORE_SECS,
        RestorePath::Cold => ETA_COLD_SECS,
    }
}
