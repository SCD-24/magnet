//! When a guest's mTLS identity must be replaced by a cold boot.
//!
//! The VM daemon loads its certificate once, when the guest boots, and a snapshot restore
//! resumes that same process from memory: the leaf minted at a cold boot
//! ([`super::identity::write_config_drive`]) is the one the guest serves until its next cold
//! boot. Each cold boot records the leaf's notAfter in [`VmLayout::identity_expiry`]. A VM whose
//! leaf expires within [`RENEWAL_MARGIN`], or that has no readable record (a VM booted before
//! records existed, whose leaf is unknown), is cold-booted instead of restored; a running or
//! paused one is reset by the lifecycle the next time it is ensured
//! ([`crate::driver::VmDriver::renewal_due`]).

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::files::{self, io_err};
use super::layout::VmLayout;
use crate::driver::DriverError;

/// How long before its leaf expires a VM is cold-booted for a new one: long enough that a VM
/// used now and then (its next ensure, or its next restore) is renewed before it can serve an
/// expired certificate. The VM daemon reports the same margin as its identity `Expiring` state
/// (`vm_daemon::post_restore::IDENTITY_RENEWAL_MARGIN`); a test keeps the two equal.
pub const RENEWAL_MARGIN: Duration = Duration::from_hours(2 * 24);

/// Why a VM's identity must be replaced by a cold boot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Due {
    /// No readable expiry record: the leaf the guest serves is unknown.
    Unrecorded,
    /// The leaf has expired.
    Expired,
    /// The leaf expires within [`RENEWAL_MARGIN`].
    Expiring,
}

impl Due {
    /// The reason, for logs.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unrecorded => "no identity expiry recorded",
            Self::Expired => "identity expired",
            Self::Expiring => "identity expires within the renewal margin",
        }
    }
}

/// Records `not_after` as the VM's identity expiry: written to a temp file, synced, renamed
/// into place, then the VM root is synced (which also makes an earlier rename in it durable).
pub async fn record(layout: &VmLayout, not_after: SystemTime) -> Result<(), DriverError> {
    let secs = not_after
        .duration_since(UNIX_EPOCH)
        .map_err(|e| DriverError::new(format!("identity expiry: {e}")))?
        .as_secs();
    let path = layout.identity_expiry();
    let tmp = path.with_extension("tmp");
    files::write_synced(&tmp, format!("{secs}\n").as_bytes()).await?;
    files::rename(&tmp, &path)?;
    files::sync(vec![layout.root().to_path_buf()]).await
}

/// Whether, at `now`, the VM's identity must be replaced by a cold boot, and why.
pub fn due(layout: &VmLayout, now: SystemTime) -> Result<Option<Due>, DriverError> {
    let path = layout.identity_expiry();
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Some(Due::Unrecorded)),
        Err(e) => return Err(io_err(&path, &e)),
    };
    let Ok(secs) = text.trim().parse::<u64>() else {
        return Ok(Some(Due::Unrecorded));
    };
    let not_after = UNIX_EPOCH + Duration::from_secs(secs);
    Ok(if not_after <= now {
        Some(Due::Expired)
    } else if not_after <= now + RENEWAL_MARGIN {
        Some(Due::Expiring)
    } else {
        None
    })
}

/// Whether a snapshot of the VM must be dropped for a cold boot because its identity is due
/// now; logs the reason when it must.
pub fn restore_refused(layout: &VmLayout) -> Result<bool, DriverError> {
    let Some(due) = due(layout, SystemTime::now())? else {
        return Ok(false);
    };
    let (vm_id, reason) = (layout.vm_id(), due.as_str());
    tracing::info!(
        vm_id,
        reason,
        "cold-booting instead of restoring the snapshot: its identity is due for renewal"
    );
    Ok(true)
}

#[cfg(test)]
#[path = "renewal_tests.rs"]
pub(crate) mod tests;
