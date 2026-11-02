//! Time limits of the `install` agent input, shared by the VM daemon that runs it and the
//! computer runtime whose call deadline has to outlast it.

/// Wall-clock limit of one install (`apt-get update` plus `apt-get install`), in seconds.
pub const INSTALL_TIMEOUT_S: u64 = 600;
/// `TimeoutStopSec` of the install unit, in seconds: how long systemd waits for apt to exit
/// after SIGTERM before it SIGKILLs the unit's cgroup, and again for the SIGKILL to land.
pub const INSTALL_STOP_TIMEOUT_S: u64 = 10;
/// Longest a timed-out install unit can take to stop, in seconds: the SIGTERM wait plus the
/// SIGKILL wait, each [`INSTALL_STOP_TIMEOUT_S`].
pub const INSTALL_STOP_BUDGET_S: u64 = 2 * INSTALL_STOP_TIMEOUT_S;
