mod server;
mod wire;

use std::collections::{BTreeMap, HashMap};
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

pub use server::{serve, MAX_TCP, MAX_TCP_CONNECTIONS, MAX_UDP, TCP_IDLE};
pub use wire::{
    answer, parse_query, Query, Reject, ANSWER_TTL, FORMERR, NOERROR, NOTIMP, NXDOMAIN, SERVFAIL,
};

pub const POOL_NET: Ipv4Addr = Ipv4Addr::new(198, 18, 0, 0);
pub const POOL_LEN: u32 = 1 << 17;
pub const MAP_TTL: Duration = Duration::from_secs(600);
pub const MAX_ENTRIES: usize = 60_000;
pub const MAX_NAME_LEN: usize = 253;
pub const MAX_LABEL_LEN: usize = 63;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub ttl: Duration,
    pub max_entries: usize,
    pub pool: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            ttl: MAP_TTL,
            max_entries: MAX_ENTRIES,
            pool: POOL_LEN,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AllocError {
    InvalidName,
    PoolExhausted,
}

struct Entry {
    offset: u32,
    expires: Instant,
    seq: u64,
}

#[derive(Default)]
struct Table {
    by_name: HashMap<String, Entry>,
    by_offset: HashMap<u32, String>,
    order: BTreeMap<u64, String>,
    retired: HashMap<u32, Instant>,
    next_seq: u64,
    cursor: u32,
}

#[derive(Clone)]
pub struct FakeDns {
    table: Arc<Mutex<Table>>,
    limits: Limits,
}

impl Default for FakeDns {
    fn default() -> Self {
        Self::new(Limits::default())
    }
}

impl FakeDns {
    #[must_use]
    pub fn new(limits: Limits) -> Self {
        let table = Table {
            cursor: 1,
            ..Table::default()
        };
        Self {
            table: Arc::new(Mutex::new(table)),
            limits,
        }
    }

    pub fn lookup_or_alloc(&self, name: &str) -> Result<Ipv4Addr, AllocError> {
        let name = normalize_name(name).ok_or(AllocError::InvalidName)?;
        let now = Instant::now();
        let mut table = self.lock();
        table.purge_expired(now);
        let offset = match table.by_name.get(&name) {
            Some(entry) => entry.offset,
            None => table.alloc(now, self.limits.pool)?,
        };
        table.touch(name, offset, now + self.limits.ttl);
        table.evict(self.limits.max_entries);
        Ok(addr_of(offset))
    }

    #[must_use]
    pub fn name_of(&self, ip: Ipv4Addr) -> Option<String> {
        let offset = u32::from(ip).wrapping_sub(u32::from(POOL_NET));
        if offset >= self.limits.pool {
            return None;
        }
        let table = self.lock();
        let name = table.by_offset.get(&offset)?;
        let live = table.by_name.get(name)?.expires > Instant::now();
        live.then(|| name.clone())
    }

    fn lock(&self) -> MutexGuard<'_, Table> {
        self.table.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Table {
    fn alloc(&mut self, now: Instant, pool: u32) -> Result<u32, AllocError> {
        for _ in 0..pool.saturating_sub(2) {
            let offset = self.cursor;
            self.cursor = if offset + 2 >= pool { 1 } else { offset + 1 };
            let reusable = self.retired.get(&offset).is_none_or(|at| *at <= now);
            if reusable && !self.by_offset.contains_key(&offset) {
                self.retired.remove(&offset);
                return Ok(offset);
            }
        }
        tracing::warn!(pool, "fake dns pool exhausted");
        Err(AllocError::PoolExhausted)
    }

    fn touch(&mut self, name: String, offset: u32, expires: Instant) {
        if let Some(old) = self.by_name.get(&name) {
            self.order.remove(&old.seq);
        }
        let seq = self.next_seq;
        self.next_seq += 1;
        self.order.insert(seq, name.clone());
        self.by_offset.insert(offset, name.clone());
        self.by_name.insert(
            name,
            Entry {
                offset,
                expires,
                seq,
            },
        );
    }

    fn purge_expired(&mut self, now: Instant) {
        while let Some(name) = self.order.values().next() {
            match self.by_name.get(name) {
                Some(entry) if entry.expires > now => break,
                _ => self.remove_oldest(),
            }
        }
    }

    fn evict(&mut self, max: usize) {
        while self.by_name.len() > max {
            self.remove_oldest();
        }
    }

    fn remove_oldest(&mut self) {
        let Some((_, name)) = self.order.pop_first() else {
            return;
        };
        if let Some(entry) = self.by_name.remove(&name) {
            self.by_offset.remove(&entry.offset);
            self.retired.insert(entry.offset, entry.expires);
        }
    }
}

fn addr_of(offset: u32) -> Ipv4Addr {
    Ipv4Addr::from(u32::from(POOL_NET).wrapping_add(offset))
}

fn hostname_byte(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_'
}

#[must_use]
pub fn normalize_name(name: &str) -> Option<String> {
    let name = name.strip_suffix('.').unwrap_or(name).to_ascii_lowercase();
    if name.len() > MAX_NAME_LEN || !name.contains('.') || name.ends_with(".localhost") {
        return None;
    }
    let labels_ok = name
        .split('.')
        .all(|l| !l.is_empty() && l.len() <= MAX_LABEL_LEN && l.bytes().all(hostname_byte));
    labels_ok.then_some(name)
}
