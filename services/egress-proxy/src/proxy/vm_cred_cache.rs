use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

use super::{pin_mismatch, ProxyState};
use crate::credentials::{CredError, CredentialRecord, CredentialStore};

pub(super) const RECORD_TTL: Duration = Duration::from_secs(5);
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

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.lock().len()
    }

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
