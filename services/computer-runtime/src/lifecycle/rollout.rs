use tonic::Code;
use tonic::Status;

use crate::machine::VmState;
use crate::store::{ImageVersionCount, VmKey, VmRow, VmStore};

use super::reset::ResetClaim;
use super::Lifecycle;

pub const IMAGE_MOVE_QUIET_SECS: i64 = 60;

pub const IMAGE_MOVES_PER_TICK: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageMove {
    Skipped,
    Moved,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ImageVersionReport {
    pub on_target: i64,
    pub on_other_versions: i64,
    pub not_installed: Vec<ImageVersionCount>,
}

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
    pub(super) async fn off_target(&self, row: &VmRow) -> bool {
        if row.image_version != self.image_version {
            return true;
        }
        self.cached_digest(row)
            .await
            .is_some_and(|current| row.image_digest.as_deref() != Some(current.as_str()))
    }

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
