use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::files::{self, io_err};
use super::layout::VmLayout;
use crate::driver::DriverError;

pub const RENEWAL_MARGIN: Duration = Duration::from_hours(2 * 24);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Due {
    Unrecorded,
    Expired,
    Expiring,
}

impl Due {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unrecorded => "no identity expiry recorded",
            Self::Expired => "identity expired",
            Self::Expiring => "identity expires within the renewal margin",
        }
    }
}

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
