//! The one rule for `computer.vm.fresh_root_next` that every state change applies, in the same
//! write (both stores call it from `VmStore::transition`).

use crate::lifecycle::REASON_VMM_LOST;
use crate::machine::{Transition, VmState};

/// What a state change to `to` for `reason` writes to `fresh_root_next`: `Some(true)` when it
/// fails the VM for any reason but `vmm_lost` (a disk that may have caused the failure is not
/// trusted), `Some(false)` when a cold boot settles RUNNING (`started`), and `None` (kept as it
/// is) otherwise, so a failed boot leaves the flag set.
#[must_use]
pub(crate) fn fresh_root_after(to: VmState, reason: &str) -> Option<bool> {
    match to {
        VmState::Failed => (reason != REASON_VMM_LOST).then_some(true),
        VmState::Running => (reason == Transition::Started.as_str()).then_some(false),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::fresh_root_after;
    use crate::lifecycle::REASON_VMM_LOST;
    use crate::machine::VmState;

    #[test]
    fn failures_but_a_lost_vmm_set_it_and_only_a_started_boot_clears_it() {
        for reason in ["fail", "timeout", "driver_timeout", "diverged"] {
            assert_eq!(fresh_root_after(VmState::Failed, reason), Some(true));
        }
        assert_eq!(fresh_root_after(VmState::Failed, REASON_VMM_LOST), None);
        assert_eq!(fresh_root_after(VmState::Running, "started"), Some(false));
        assert_eq!(fresh_root_after(VmState::Running, "wake"), None);
        assert_eq!(fresh_root_after(VmState::Starting, "reset"), None);
    }
}
