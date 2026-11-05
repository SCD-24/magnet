//! The size of an agent's isolated VM: what the user may ask for within the deployment's caps, and
//! what a cold boot then uses. CPU and memory apply at the next cold boot only; a snapshot restore
//! keeps the size it was taken at. The workspace volume grows at a cold boot and never shrinks.

use tonic::Status;

/// CPU, memory and workspace of a VM, each concrete.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VmSize {
    /// Guest vCPUs.
    pub vcpus: u32,
    /// Guest memory in MiB.
    pub mem_mib: u32,
    /// Workspace volume in GiB.
    pub workspace_gib: u32,
}

/// The deployment's default and largest size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SizeLimits {
    /// What a VM with nothing stored boots at; also the least that can be stored.
    pub default: VmSize,
    /// The most that can be stored.
    pub max: VmSize,
}

impl SizeLimits {
    /// The limits of a driver with no deployment configuration behind it.
    pub const UNCONFIGURED: Self = Self {
        default: VmSize {
            vcpus: 2,
            mem_mib: 2048,
            workspace_gib: 10,
        },
        max: VmSize {
            vcpus: 8,
            mem_mib: 16_384,
            workspace_gib: 100,
        },
    };
}

/// What the user stored; unset means the deployment default.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SizeRequest {
    /// Guest vCPUs.
    pub vcpus: Option<u32>,
    /// Guest memory in MiB.
    pub mem_mib: Option<u32>,
    /// Workspace volume in GiB.
    pub workspace_gib: Option<u32>,
}

impl SizeRequest {
    /// Whether anything is stored.
    #[must_use]
    pub fn is_set(&self) -> bool {
        *self != Self::default()
    }

    /// Whether a value is above `max`, as a stored value is once a cap was lowered.
    #[must_use]
    pub fn above(&self, max: VmSize) -> bool {
        self.vcpus.is_some_and(|v| v > max.vcpus)
            || self.mem_mib.is_some_and(|v| v > max.mem_mib)
            || self.workspace_gib.is_some_and(|v| v > max.workspace_gib)
    }
}

/// What a cold boot uses, reaching the driver through [`crate::driver::VmSpec`]. Unset means the
/// deployment default.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BootSize {
    /// Guest vCPUs.
    pub vcpus: Option<u32>,
    /// Guest memory in MiB.
    pub mem_mib: Option<u32>,
    /// The size the workspace volume should reach; a larger volume stays as it is.
    pub workspace_gib: Option<u32>,
    /// A workspace that cannot grow is logged and the boot goes on at its present size: an earlier
    /// boot at this size failed, and the VM must not stay down for it.
    pub grow_best_effort: bool,
}

/// Why a VM does not boot at its stored size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SizeFailure {
    /// The host has less memory available than the size asks for.
    HostMemoryInsufficient,
    /// The workspace volume could not be grown.
    WorkspaceGrowFailed,
    /// The boot failed some other way.
    BootFailed,
    /// A stored value is above a cap lowered since it was saved.
    AboveCap,
}

impl SizeFailure {
    /// The stable name, stored and sent to the caller.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::HostMemoryInsufficient => HOST_MEMORY_INSUFFICIENT,
            Self::WorkspaceGrowFailed => WORKSPACE_GROW_FAILED,
            Self::BootFailed => "boot_failed",
            Self::AboveCap => SIZE_ABOVE_CAP,
        }
    }

    /// Parses a stored name.
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        [
            Self::HostMemoryInsufficient,
            Self::WorkspaceGrowFailed,
            Self::BootFailed,
            Self::AboveCap,
        ]
        .into_iter()
        .find(|f| f.as_str() == s)
    }
}

/// A size above a deployment cap.
pub const SIZE_ABOVE_CAP: &str = "size_above_cap";
/// A size below the deployment default.
pub const SIZE_BELOW_DEFAULT: &str = "size_below_default";
/// A workspace below the value stored now.
pub const WORKSPACE_CANNOT_SHRINK: &str = "workspace_cannot_shrink";
/// A cold boot refused because the host lacks the memory it asks for.
pub const HOST_MEMORY_INSUFFICIENT: &str = "host_memory_insufficient";
/// A workspace volume that could not be grown.
pub const WORKSPACE_GROW_FAILED: &str = "workspace_grow_failed";

/// Refuses `new` unless it is within `limits` and keeps the workspace at or above `stored`, whoever
/// the caller is. Nothing is clamped. Clearing a value is always allowed, and a value left as it
/// is stands even when a cap was lowered since. `INVALID_ARGUMENT` with a stable message.
#[allow(clippy::result_large_err)]
pub fn validate(
    new: &SizeRequest,
    stored: &SizeRequest,
    limits: &SizeLimits,
) -> Result<(), Status> {
    let (def, max) = (limits.default, limits.max);
    check_value(new.vcpus, stored.vcpus, def.vcpus, max.vcpus)?;
    check_value(new.mem_mib, stored.mem_mib, def.mem_mib, max.mem_mib)?;
    check_value(
        new.workspace_gib,
        stored.workspace_gib,
        def.workspace_gib,
        max.workspace_gib,
    )?;
    let shrinks = matches!(
        (new.workspace_gib, stored.workspace_gib),
        (Some(new), Some(old)) if new < old
    );
    if shrinks {
        return Err(Status::invalid_argument(WORKSPACE_CANNOT_SHRINK));
    }
    Ok(())
}

/// Refuses `value` outside `least..=most`, unless it is unset or the value already `stored`.
#[allow(clippy::result_large_err)]
fn check_value(
    value: Option<u32>,
    stored: Option<u32>,
    least: u32,
    most: u32,
) -> Result<(), Status> {
    match value.filter(|v| Some(*v) != stored) {
        Some(v) if v > most => Err(Status::invalid_argument(SIZE_ABOVE_CAP)),
        Some(v) if v < least => Err(Status::invalid_argument(SIZE_BELOW_DEFAULT)),
        _ => Ok(()),
    }
}

/// What an isolated VM cold-boots at. The stored size, unless a boot at it failed (`failure`) or a
/// value is above a cap lowered since it was saved: then the last `booted` vCPUs and memory, else
/// the defaults, and never the size that failed. The workspace stays as requested in either case,
/// as a boot that keeps the VM up must not forget it, but may then fail to grow without failing
/// the boot.
#[must_use]
pub fn boot_size(
    stored: &SizeRequest,
    failure: Option<SizeFailure>,
    booted: Option<VmSize>,
    limits: &SizeLimits,
) -> BootSize {
    if failure.is_none() && !stored.above(limits.max) {
        return BootSize {
            vcpus: stored.vcpus,
            mem_mib: stored.mem_mib,
            workspace_gib: stored.workspace_gib,
            grow_best_effort: false,
        };
    }
    let (def, max) = (limits.default, limits.max);
    let failed = (
        stored.vcpus.unwrap_or(def.vcpus),
        stored.mem_mib.unwrap_or(def.mem_mib),
    );
    let last = booted.filter(|b| {
        b.vcpus <= max.vcpus && b.mem_mib <= max.mem_mib && (b.vcpus, b.mem_mib) != failed
    });
    BootSize {
        vcpus: last.map(|b| b.vcpus),
        mem_mib: last.map(|b| b.mem_mib),
        workspace_gib: stored.workspace_gib.filter(|w| *w <= max.workspace_gib),
        grow_best_effort: true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: SizeLimits = SizeLimits::UNCONFIGURED;

    fn size(vcpus: Option<u32>, mem_mib: Option<u32>, workspace_gib: Option<u32>) -> SizeRequest {
        SizeRequest {
            vcpus,
            mem_mib,
            workspace_gib,
        }
    }

    fn refusal(new: SizeRequest, stored: SizeRequest) -> Option<String> {
        let refused = validate(&new, &stored, &LIMITS).err()?;
        assert_eq!(refused.code(), tonic::Code::InvalidArgument);
        Some(refused.message().to_string())
    }

    #[test]
    fn a_size_is_refused_above_a_cap_and_below_a_default_and_never_clamped() {
        let none = SizeRequest::default();
        for (bad, why) in [
            (size(Some(9), None, None), SIZE_ABOVE_CAP),
            (size(None, Some(16_385), None), SIZE_ABOVE_CAP),
            (size(None, None, Some(101)), SIZE_ABOVE_CAP),
            (size(Some(1), None, None), SIZE_BELOW_DEFAULT),
            (size(None, Some(2047), None), SIZE_BELOW_DEFAULT),
            (size(None, None, Some(9)), SIZE_BELOW_DEFAULT),
        ] {
            assert_eq!(refusal(bad, none).as_deref(), Some(why), "{bad:?}");
        }
        for good in [
            none,
            size(Some(2), Some(2048), Some(10)),
            size(Some(8), Some(16_384), Some(100)),
        ] {
            assert_eq!(refusal(good, none), None, "{good:?}");
        }
    }

    #[test]
    fn the_workspace_cannot_go_below_the_stored_value_but_may_be_cleared() {
        let stored = size(None, None, Some(50));
        assert_eq!(
            refusal(size(None, None, Some(49)), stored).as_deref(),
            Some(WORKSPACE_CANNOT_SHRINK)
        );
        assert_eq!(refusal(size(None, None, Some(50)), stored), None);
        assert_eq!(refusal(size(None, None, Some(51)), stored), None);
        assert_eq!(refusal(SizeRequest::default(), stored), None);
    }

    #[test]
    fn a_value_left_as_it_is_stands_after_a_cap_was_lowered() {
        let stored = size(Some(16), None, None);
        assert_eq!(refusal(stored, stored), None);
        assert_eq!(
            refusal(size(Some(17), None, None), stored).as_deref(),
            Some(SIZE_ABOVE_CAP)
        );
    }

    #[test]
    fn a_boot_uses_the_stored_size_while_nothing_failed() {
        let stored = size(Some(4), None, Some(20));
        let boot = boot_size(&stored, None, None, &LIMITS);
        assert_eq!(
            boot,
            BootSize {
                vcpus: Some(4),
                mem_mib: None,
                workspace_gib: Some(20),
                grow_best_effort: false,
            }
        );
    }

    #[test]
    fn after_a_failure_a_boot_falls_back_to_the_last_booted_cpu_and_memory() {
        let stored = size(Some(8), Some(8192), Some(20));
        let failure = Some(SizeFailure::HostMemoryInsufficient);
        let booted = VmSize {
            vcpus: 4,
            mem_mib: 4096,
            workspace_gib: 10,
        };
        let expected = |vcpus, mem_mib| BootSize {
            vcpus,
            mem_mib,
            workspace_gib: Some(20),
            grow_best_effort: true,
        };
        assert_eq!(
            boot_size(&stored, failure, Some(booted), &LIMITS),
            expected(Some(4), Some(4096))
        );
        assert_eq!(
            boot_size(&stored, failure, None, &LIMITS),
            expected(None, None),
            "nothing booted yet: the defaults"
        );
        let same = VmSize {
            vcpus: 8,
            mem_mib: 8192,
            workspace_gib: 10,
        };
        assert_eq!(
            boot_size(&stored, failure, Some(same), &LIMITS),
            expected(None, None),
            "the size that failed is never retried, even if it booted before"
        );
    }

    #[test]
    fn a_value_above_a_lowered_cap_is_not_booted_and_not_clamped() {
        let stored = size(Some(16), None, Some(200));
        let boot = boot_size(&stored, None, None, &LIMITS);
        assert_eq!(
            boot,
            BootSize {
                grow_best_effort: true,
                ..BootSize::default()
            }
        );
    }

    #[test]
    fn every_failure_name_parses_back() {
        for f in [
            SizeFailure::HostMemoryInsufficient,
            SizeFailure::WorkspaceGrowFailed,
            SizeFailure::BootFailed,
            SizeFailure::AboveCap,
        ] {
            assert_eq!(SizeFailure::parse(f.as_str()), Some(f));
        }
        assert_eq!(SizeFailure::parse("nope"), None);
    }
}
