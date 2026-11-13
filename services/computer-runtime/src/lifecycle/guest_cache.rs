//! What the lifecycle keeps about a VM's guest between actions: the channel to its daemon (held
//! by the desktop driver) and the digest of the target image on disk. Both are dropped whenever the
//! guest is replaced or stops running ([`Lifecycle::forget_guest`]): every bring-up (start, reset,
//! resume, restore, restore from cold storage), every sleep-direction edge (pause, hibernate,
//! archive, retire) and a VM failed `vmm_lost`.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use super::Lifecycle;
use crate::driver::{DriverError, VmSpec};
use crate::store::VmRow;

/// Seconds a digest read from the target image on disk is used before it is read again, so an
/// image rebuilt in place under a long-running VM is noticed within this time. A VM whose guest was replaced or
/// stopped since has its digest read again at its next ensure.
const DIGEST_REFRESH_SECS: i64 = 60;

/// One read of an image's digest: the image version read, its digest, and when (Unix seconds).
#[derive(Clone)]
struct DigestRead {
    image_version: String,
    digest: Option<String>,
    read_at: i64,
}

/// The last digest read per VM id, used for [`DIGEST_REFRESH_SECS`].
#[derive(Default)]
pub(super) struct Digests(Mutex<HashMap<String, DigestRead>>);

impl Digests {
    fn reads(&self) -> MutexGuard<'_, HashMap<String, DigestRead>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The last read of image `image_version` for VM `vm_id`, while it is fresh at `now`.
    fn get(&self, vm_id: &str, image_version: &str, now: i64) -> Option<DigestRead> {
        let reads = self.reads();
        let read = reads.get(vm_id)?;
        let fresh = now - read.read_at < DIGEST_REFRESH_SECS;
        (fresh && read.image_version == image_version).then(|| read.clone())
    }

    /// Keeps `digest`, read at `now` of image `image_version` for VM `vm_id`; drops reads no
    /// longer fresh.
    fn put(&self, vm_id: &str, image_version: &str, digest: Option<String>, now: i64) {
        let mut reads = self.reads();
        reads.retain(|_, r| now - r.read_at < DIGEST_REFRESH_SECS);
        let read = DigestRead {
            image_version: image_version.to_owned(),
            digest,
            read_at: now,
        };
        reads.insert(vm_id.to_owned(), read);
    }

    /// Drops the digest read for VM `vm_id`.
    fn forget(&self, vm_id: &str) {
        self.reads().remove(vm_id);
    }
}

/// The digest of a read, or `None` (logged) when it failed: the VM is then never judged stale.
fn logged(row: &VmRow, read: Result<Option<String>, DriverError>) -> Option<String> {
    read.unwrap_or_else(|e| {
        tracing::warn!(vm_id = %row.id, error = %e, "image digest unreadable");
        None
    })
}

impl Lifecycle {
    /// Drops the daemon channel and the digest read kept for VM `vm_id`: its guest is about to
    /// be replaced, or stops running.
    pub(super) fn forget_guest(&self, vm_id: &str) {
        self.desktops.forget(vm_id);
        self.digests.forget(vm_id);
    }

    /// `row`'s spec on the target image (`VM_IMAGE_VERSION`), which its next cold boot uses.
    pub(super) fn target_spec(&self, row: &VmRow) -> VmSpec {
        VmSpec {
            image_version: self.image_version.clone(),
            ..row.spec()
        }
    }

    /// The digest of the target image now on disk; `None` when it has none or cannot be read
    /// (then no VM on the target version is judged stale).
    pub(super) async fn current_digest(&self, row: &VmRow) -> Option<String> {
        logged(row, self.driver.image_digest(&self.target_spec(row)).await)
    }

    /// [`Self::current_digest`], read again only once the last read for `row` is
    /// [`DIGEST_REFRESH_SECS`] old or was dropped ([`Self::forget_guest`]). A failed read is not
    /// kept: the next call reads again.
    pub(super) async fn cached_digest(&self, row: &VmRow) -> Option<String> {
        let now = self.clock.now_secs();
        if let Some(read) = self.digests.get(&row.id, &self.image_version, now) {
            return read.digest;
        }
        let read = self.driver.image_digest(&self.target_spec(row)).await;
        if let Ok(digest) = &read {
            self.digests
                .put(&row.id, &self.image_version, digest.clone(), now);
        }
        logged(row, read)
    }
}
