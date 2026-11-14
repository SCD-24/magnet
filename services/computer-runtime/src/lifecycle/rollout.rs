//! Rolling VMs onto the target image (`VM_IMAGE_VERSION`). A VM is off target when the image
//! version it last cold-booted from is not the target, or when the digest it recorded is not the
//! digest of the target image now on disk (the version was rebuilt in place). Every cold boot
//! boots the target and records its version and digest ([`Lifecycle::retarget`]). A VM off target
//! is moved only at a safe point: a PAUSED, HIBERNATED or ARCHIVED VM at its next wake
//! ([`Lifecycle::reset_if_stale`]), a RUNNING VM by the idle loop once it is quiet and a restart
//! would hurt no work on it ([`Lifecycle::move_onto_target`]), and any VM at an explicit restart
//! or reset. A RUNNING VM is never reset because it is used. At startup the runtime logs how
//! many VMs each image version has ([`log_image_versions`]).

use tonic::Code;
use tonic::Status;

use crate::machine::VmState;
use crate::store::{ImageVersionCount, VmKey, VmRow, VmStore};

use super::reset::ResetClaim;
use super::Lifecycle;

/// Seconds a RUNNING VM off the target image must have been inactive before the idle loop moves
/// it onto the target (and only when a restart would hurt no work on it).
pub const IMAGE_MOVE_QUIET_SECS: i64 = 60;

/// Most cold boots onto the target image one idle scan attempts (a failed boot counts; a VM its
/// checks skip does not). Each boot can take up to `VM_READY_TIMEOUT_SECS`, and the scan runs one
/// at a time, so the cap keeps a rollout from holding up pauses, hibernations, archives and the
/// program sweep; the remaining VMs move on later scans.
pub const IMAGE_MOVES_PER_TICK: usize = 5;

/// What [`Lifecycle::move_onto_target`] did with one VM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageMove {
    /// No cold boot: on target, a check refused, a live view is open, or the row moved on.
    Skipped,
    /// Cold-booted onto the target.
    Moved,
    /// A cold boot onto the target was attempted and failed.
    Failed,
}

/// The VMs per image version against the target, as logged at startup.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ImageVersionReport {
    /// VMs whose image version is the target.
    pub on_target: i64,
    /// VMs on any other version; they move onto the target at their next safe point.
    pub on_other_versions: i64,
    /// Other versions whose image is not installed, with their VM counts: a cold boot of one
    /// before it moves onto the target would fail.
    pub not_installed: Vec<ImageVersionCount>,
}

/// Splits `counts` into VMs on `target` and on other versions, and names the other versions
/// that `installed` says are not on disk.
#[must_use]
pub fn classify_image_versions(
    counts: &[ImageVersionCount],
    target: &str,
    installed: &dyn Fn(&str) -> bool,
) -> ImageVersionReport {
    let mut report = ImageVersionReport::default();
    for c in counts {
        if c.image_version == target {
            report.on_target += c.count;
            continue;
        }
        report.on_other_versions += c.count;
        if !installed(&c.image_version) {
            report.not_installed.push(c.clone());
        }
    }
    report
}

/// Logs the VMs per image version against `target` once at startup, and warns for each other
/// version whose image `installed` says is missing. A failed count is logged and skipped: it
/// never stops startup.
pub async fn log_image_versions(
    store: &dyn VmStore,
    target: &str,
    installed: &dyn Fn(&str) -> bool,
) {
    let counts = match store.image_version_counts().await {
        Ok(counts) => counts,
        Err(e) => {
            tracing::warn!(error = %e, "cannot count vms per image version");
            return;
        }
    };
    let report = classify_image_versions(&counts, target, installed);
    for missing in &report.not_installed {
        tracing::warn!(
            image_version = %missing.image_version,
            vms = missing.count,
            target_version = target,
            "image not installed: its vms move onto the target at their next safe point, \
             but a cold boot before that would fail"
        );
    }
    let versions: Vec<String> = counts
        .iter()
        .map(|c| format!("{}={}", c.image_version, c.count))
        .collect();
    tracing::info!(
        target_version = target,
        versions = %versions.join(" "),
        vms_on_target_version = report.on_target,
        vms_on_other_versions = report.on_other_versions,
        "vms per image version"
    );
}

impl Lifecycle {
    /// Whether `row` is off the target image: another version, or a recorded digest that is not
    /// the target's digest now on disk. A target without a digest (or one that cannot be read)
    /// leaves a VM on the target version where it is. The digest on disk is read at most once a
    /// minute per guest ([`Self::cached_digest`]).
    pub(super) async fn off_target(&self, row: &VmRow) -> bool {
        if row.image_version != self.image_version {
            return true;
        }
        self.cached_digest(row)
            .await
            .is_some_and(|current| row.image_digest.as_deref() != Some(current.as_str()))
    }

    /// Resets the VM for `key` onto the target image when `row` is PAUSED, HIBERNATED or ARCHIVED
    /// with no claim and off target: it would otherwise resume or restore the old image. The
    /// snapshot is dropped, as by any reset. Returns the reset row, or `None` when the VM is on
    /// target or not asleep (a RUNNING VM is moved only by [`Self::move_onto_target`]).
    pub(super) async fn reset_if_stale(
        &self,
        key: &VmKey,
        row: &VmRow,
    ) -> Result<Option<VmRow>, Status> {
        let asleep = matches!(
            row.state,
            VmState::Paused | VmState::Hibernated | VmState::Archived
        );
        if !asleep || row.pending.is_some() || !self.off_target(row).await {
            return Ok(None);
        }
        self.log_move(row, "resetting the vm onto the target image at its wake");
        self.reset_unless_moved(key, Some(row.version))
            .await
            .map(Some)
    }

    /// Moves the RUNNING, unclaimed `row` onto the target image when it is off target and a
    /// restart would hurt no work on it ([`Self::quiet_for_move`]). The caller has seen it quiet.
    /// A failed cold boot is logged and answers [`ImageMove::Failed`]; an error is returned only
    /// before any boot was attempted.
    pub async fn move_onto_target(&self, row: &VmRow) -> Result<ImageMove, Status> {
        if row.state != VmState::Running || row.pending.is_some() || !self.off_target(row).await {
            return Ok(ImageMove::Skipped);
        }
        if !self.quiet_for_move(row).await? {
            return Ok(ImageMove::Skipped);
        }
        let key = VmKey {
            user_id: row.user_id.clone(),
            kind: row.kind,
            agent_id: row.agent_id.clone(),
        };
        let (ResetClaim::Claimed(starting), was_running) = self
            .claim_reset_noting_running(&key, Some(row.version))
            .await?
        else {
            return Ok(ImageMove::Skipped);
        };
        self.log_move(row, "moving the quiet vm onto the target image");
        match self.boot_reset_syncing(starting, was_running).await {
            Ok(_) => Ok(ImageMove::Moved),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %row.id, "image move failed");
                Ok(ImageMove::Failed)
            }
        }
    }

    /// Whether a restart of `row` would hurt no work on it: no agent on it has its input held or
    /// an unfinished task, no programs run on it (the checks of `RestartToApply`), and no agent on
    /// it has a live view open.
    async fn quiet_for_move(&self, row: &VmRow) -> Result<bool, Status> {
        let agents = self.agents_on_vm(row).await?;
        if agents.iter().any(|a| self.control.viewing(&row.user_id, a)) {
            return Ok(false);
        }
        match self.check_restart(row, &agents, false).await {
            Ok(()) => Ok(true),
            Err(e) if e.code() == Code::FailedPrecondition => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// Records on the start- or reset-claimed `claimed` the target image's version and digest,
    /// which its cold boot uses. One that cannot be recorded is logged and the boot goes ahead on
    /// the image the row names: the VM stays off target and is moved at a later safe point.
    pub(super) async fn retarget(&self, claimed: VmRow) -> VmRow {
        let digest = self.current_digest(&claimed).await;
        if claimed.image_version == self.image_version && claimed.image_digest == digest {
            return claimed;
        }
        let set = self
            .store
            .set_image(&claimed, &self.image_version, digest.as_deref());
        match set.await {
            Ok(Some(recorded)) => recorded,
            Ok(None) => {
                tracing::warn!(vm_id = %claimed.id, "target image not recorded: row moved on");
                claimed
            }
            Err(e) => {
                tracing::error!(vm_id = %claimed.id, error = %e, "target image not recorded");
                claimed
            }
        }
    }

    fn log_move(&self, row: &VmRow, message: &'static str) {
        tracing::info!(
            vm_id = %row.id,
            state = row.state.as_str(),
            image_version = %row.image_version,
            recorded = row.image_digest.as_deref().unwrap_or("none"),
            target = %self.image_version,
            "{message}"
        );
    }
}
