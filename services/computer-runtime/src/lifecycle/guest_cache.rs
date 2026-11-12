//! What the lifecycle keeps about a VM's guest between actions: the channel to its daemon (held
//! by the desktop driver) and the digest of its image on disk. Both are dropped whenever the
//! guest is replaced or stops running ([`Lifecycle::forget_guest`]): every bring-up (start, reset,
//! resume, restore, restore from cold storage), every sleep-direction edge (pause, hibernate,
//! archive, retire) and a VM failed `vmm_lost`.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use super::Lifecycle;
use crate::driver::DriverError;
use crate::store::VmRow;

/// Seconds a digest read from the image on disk is used before it is read again, so an image
/// rebuilt under a long-running VM is noticed within this time. A VM whose guest was replaced or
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

    /// The last read for `row`'s image, while it is fresh at `now`.
    fn get(&self, row: &VmRow, now: i64) -> Option<DigestRead> {
        let reads = self.reads();
        let read = reads.get(&row.id)?;
        let fresh = now - read.read_at < DIGEST_REFRESH_SECS;
        (fresh && read.image_version == row.image_version).then(|| read.clone())
    }

    /// Keeps `digest`, read at `now` for `row`'s image; drops reads no longer fresh.
    fn put(&self, row: &VmRow, digest: Option<String>, now: i64) {
        let mut reads = self.reads();
        reads.retain(|_, r| now - r.read_at < DIGEST_REFRESH_SECS);
        let read = DigestRead {
            image_version: row.image_version.clone(),
            digest,
            read_at: now,
        };
        reads.insert(row.id.clone(), read);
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

    /// The digest of `row`'s image now on disk; `None` when it has none or cannot be read (then
    /// the VM is never judged stale).
    pub(super) async fn current_digest(&self, row: &VmRow) -> Option<String> {
        logged(row, self.driver.image_digest(&row.spec()).await)
    }

    /// [`Self::current_digest`], read again only once the last read for `row` is
    /// [`DIGEST_REFRESH_SECS`] old or was dropped ([`Self::forget_guest`]). A failed read is not
    /// kept: the next call reads again.
    pub(super) async fn cached_digest(&self, row: &VmRow) -> Option<String> {
        let now = self.clock.now_secs();
        if let Some(read) = self.digests.get(row, now) {
            return read.digest;
        }
        let read = self.driver.image_digest(&row.spec()).await;
        if let Ok(digest) = &read {
            self.digests.put(row, digest.clone(), now);
        }
        logged(row, read)
    }
}
