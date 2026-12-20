use crate::lifecycle::REASON_VMM_LOST;
use crate::machine::{Transition, VmState};

#[must_use]
pub(crate) fn fresh_root_after(to: VmState, reason: &str) -> Option<bool> {
    match to {
        VmState::Failed => (reason != REASON_VMM_LOST).then_some(true),
        VmState::Running => (reason == Transition::Started.as_str()).then_some(false),
        _ => None,
    }
}

#[must_use]
pub(crate) fn starts_cold(to: VmState, reason: &str) -> bool {
    to == VmState::Running && reason == Transition::Started.as_str()
}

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
