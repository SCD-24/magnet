use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use super::Lifecycle;
use crate::driver::{DriverError, VmSpec};
use crate::store::VmRow;

const DIGEST_REFRESH_SECS: i64 = 60;

#[derive(Clone)]
struct DigestRead {
    image_version: String,
    digest: Option<String>,
    read_at: i64,
}

#[derive(Default)]
pub(super) struct Digests(Mutex<HashMap<String, DigestRead>>);

impl Digests {
    fn reads(&self) -> MutexGuard<'_, HashMap<String, DigestRead>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn get(&self, vm_id: &str, image_version: &str, now: i64) -> Option<DigestRead> {
        let reads = self.reads();
        let read = reads.get(vm_id)?;
        let fresh = now - read.read_at < DIGEST_REFRESH_SECS;
        (fresh && read.image_version == image_version).then(|| read.clone())
    }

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

    fn forget(&self, vm_id: &str) {
        self.reads().remove(vm_id);
    }
}

fn logged(row: &VmRow, read: Result<Option<String>, DriverError>) -> Option<String> {
    read.unwrap_or_else(|e| {
        tracing::warn!(vm_id = %row.id, error = %e, "image digest unreadable");
        None
    })
}

impl Lifecycle {
    pub(super) fn forget_guest(&self, vm_id: &str) {
        self.desktops.forget(vm_id);
        self.digests.forget(vm_id);
    }

    pub(super) fn target_spec(&self, row: &VmRow) -> VmSpec {
        VmSpec {
            image_version: self.image_version.clone(),
            ..row.spec()
        }
    }

    pub(super) async fn current_digest(&self, row: &VmRow) -> Option<String> {
        logged(row, self.driver.image_digest(&self.target_spec(row)).await)
    }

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
