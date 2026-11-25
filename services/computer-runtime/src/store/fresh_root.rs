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

/// Whether a state change to `to` for `reason` is a cold boot settling RUNNING (`started`): the
/// only change that can clear `fresh_root_next` or `root_tainted`.
#[must_use]
pub(crate) fn starts_cold(to: VmState, reason: &str) -> bool {
    to == VmState::Running && reason == Transition::Started.as_str()
}

/// Whether a state change clears `computer.vm.root_tainted` (#900): only a cold boot that settles
/// RUNNING and whose boot asked for a fresh system disk (`fresh_root_next` as it was *before*
/// this change; a Reset always sets it). A wake, resume, restore, a failure, or a boot that kept
/// its disk never clears it.
#[must_use]
pub(crate) fn clears_root_taint(to: VmState, reason: &str, fresh_root_next: bool) -> bool {
    starts_cold(to, reason) && fresh_root_next
}

#[cfg(test)]
mod tests {
    use super::{clears_root_taint, fresh_root_after, starts_cold};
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

    #[test]
    fn only_a_started_boot_on_a_fresh_disk_clears_the_root_taint() {
        assert!(starts_cold(VmState::Running, "started"));
        assert!(!starts_cold(VmState::Running, "wake"));
        assert!(!starts_cold(VmState::Starting, "started"));
        assert!(clears_root_taint(VmState::Running, "started", true));
        assert!(!clears_root_taint(VmState::Running, "started", false));
        for (to, reason) in [
            (VmState::Running, "wake"),
            (VmState::Running, "resume"),
            (VmState::Starting, "reset"),
            (VmState::Failed, "fail"),
            (VmState::Failed, REASON_VMM_LOST),
            (VmState::Paused, "pause"),
        ] {
            assert!(!clears_root_taint(to, reason, true), "{to:?} {reason}");
        }
    }
}
