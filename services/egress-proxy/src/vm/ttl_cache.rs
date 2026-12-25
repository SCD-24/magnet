use std::collections::HashMap;
use std::hash::Hash;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

#[derive(Debug)]
pub struct TtlCache<K, V> {
    entries: Mutex<HashMap<K, (V, Instant)>>,
    max_entries: usize,
}

impl<K: Eq + Hash, V: Copy> TtlCache<K, V> {
    #[must_use]
    pub fn new(max_entries: usize) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            max_entries,
        }
    }

    #[must_use]
    pub fn get(&self, key: &K, ttl: Duration) -> Option<V> {
        self.get_with_ttl(key, |_| ttl)
    }

    #[must_use]
    pub fn get_with_ttl(&self, key: &K, ttl: impl Fn(V) -> Duration) -> Option<V> {
        let entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        let (value, at) = entries.get(key)?;
        (at.elapsed() < ttl(*value)).then_some(*value)
    }

    pub fn insert(&self, key: K, value: V, ttl: Duration) {
        self.insert_with_ttl(key, value, |_| ttl);
    }

    pub fn insert_with_ttl(&self, key: K, value: V, ttl: impl Fn(V) -> Duration) {
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        if entries.len() >= self.max_entries {
            entries.retain(|_, (v, at)| at.elapsed() < ttl(*v));
        }
        if entries.len() < self.max_entries || entries.contains_key(&key) {
            entries.insert(key, (value, Instant::now()));
        }
    }

    #[cfg(test)]
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .len()
    }

    #[cfg(test)]
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}
