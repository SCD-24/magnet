//! Credential records of intercepted VM requests, reused per `(uid, handle)`
//! for [`RECORD_TTL`]. Only `pinned_credential` reads it, after the checks
//! that run before any Vault read; every pin is still checked on each use.
//! Missing records and store errors are never kept. No revoke or new value
//! reaches the proxy, so either takes hold within [`RECORD_TTL`].

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

use super::{pin_mismatch, ProxyState};
use crate::credentials::{CredError, CredentialRecord, CredentialStore};

/// How long a credential record read from the store is reused.
pub(super) const RECORD_TTL: Duration = Duration::from_secs(5);
/// Most credential records kept in memory.
pub(super) const RECORD_CACHE_MAX: usize = 1024;

type Key = (String, String);

struct Held {
    record: Arc<CredentialRecord>,
    read_at: Instant,
}

impl Held {
    fn is_fresh(&self) -> bool {
        self.read_at.elapsed() < RECORD_TTL
    }
}

/// Records per `(uid, handle)`; a stale one is dropped when it is next looked
/// up or when another record is stored.
#[derive(Default)]
pub(super) struct CredCache {
    entries: Mutex<HashMap<Key, Held>>,
}

impl CredCache {
    fn lock(&self) -> MutexGuard<'_, HashMap<Key, Held>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn fresh(&self, key: &Key) -> Option<Arc<CredentialRecord>> {
        let mut entries = self.lock();
        let held = entries.get(key)?;
        if held.is_fresh() {
            return Some(held.record.clone());
        }
        entries.remove(key);
        None
    }

    fn store(&self, key: Key, record: Arc<CredentialRecord>) {
        let mut entries = self.lock();
        entries.retain(|_, held| held.is_fresh());
        if entries.len() >= RECORD_CACHE_MAX {
            entries.clear();
        }
        let read_at = Instant::now();
        entries.insert(key, Held { record, read_at });
    }

    /// Records currently held.
    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.lock().len()
    }

    /// `uid`'s record for `handle`, from the cache or `creds`.
    ///
    /// # Errors
    /// The store's error; it is not kept.
    pub(super) async fn lookup(
        &self,
        creds: &dyn CredentialStore,
        uid: &str,
        handle: &str,
    ) -> Result<Arc<CredentialRecord>, CredError> {
        let key = (uid.to_owned(), handle.to_owned());
        if let Some(record) = self.fresh(&key) {
            return Ok(record);
        }
        let record = Arc::new(creds.resolve_record(uid, handle).await?);
        self.store(key, record.clone());
        Ok(record)
    }
}

/// The session's credential, only if pinned to exactly this host: the record
/// must name it, and `EGRESS_CRED_HOST_PINS` is honoured as on the service path.
pub(super) async fn pinned_credential(
    state: &ProxyState,
    cache: &CredCache,
    (uid, handle, host): (&str, &str, &str),
) -> Result<Arc<CredentialRecord>, CredError> {
    if pin_mismatch(state, handle, host) {
        return Err(CredError::HostMismatch);
    }
    let record = cache.lookup(state.creds.as_ref(), uid, handle).await?;
    if record.host.is_none() || !record.allows(host) {
        return Err(CredError::HostMismatch);
    }
    Ok(record)
}
