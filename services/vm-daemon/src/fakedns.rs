//! Fake DNS for transparent egress: every hostname a guest process looks up gets a stable
//! address from the pool `198.18.0.0/15`, so a later connect to that address maps back to the
//! name. The stub on `127.0.0.1:53` answers every query itself and never sends one on: an A
//! query gets one pool address, every other type an empty NOERROR (a dropped AAAA stalls glibc
//! for seconds), and a name with nothing to proxy gets NXDOMAIN.
//!
//! The A record TTL ([`ANSWER_TTL`], 60 s) is far below the map TTL ([`MAP_TTL`], 600 s), so an
//! answer an application cached still maps when it connects.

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

/// First address of the pool the names map to.
pub const POOL_NET: Ipv4Addr = Ipv4Addr::new(198, 18, 0, 0);
/// Addresses in the pool (a /15); its first and last are never handed out.
pub const POOL_LEN: u32 = 1 << 17;
/// How long a name keeps its address after its last lookup.
pub const MAP_TTL: Duration = Duration::from_secs(600);
/// Most names mapped at once; the least recently looked up goes first.
pub const MAX_ENTRIES: usize = 60_000;
/// Longest hostname, without its trailing dot.
pub const MAX_NAME_LEN: usize = 253;
/// Longest label of a hostname.
pub const MAX_LABEL_LEN: usize = 63;

/// The sizes a [`FakeDns`] map works with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// How long a name keeps its address after its last lookup.
    pub ttl: Duration,
    /// Most names mapped at once.
    pub max_entries: usize,
    /// Addresses in the pool from [`POOL_NET`]; its first and last are never handed out.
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

/// Why a name got no address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AllocError {
    /// Not a hostname with something to proxy (see [`normalize_name`]).
    InvalidName,
    /// Every pool address is mapped or still inside the TTL of the name it last served.
    PoolExhausted,
}

struct Entry {
    offset: u32,
    expires: Instant,
    seq: u64,
}

/// The map. Every lookup moves its name to the back of `order` with expiry `now + ttl`, so
/// `order` is least-recently-used order and expiry order at once.
#[derive(Default)]
struct Table {
    by_name: HashMap<String, Entry>,
    by_offset: HashMap<u32, String>,
    order: BTreeMap<u64, String>,
    /// Offsets of evicted names, with when they may serve another name.
    retired: HashMap<u32, Instant>,
    next_seq: u64,
    cursor: u32,
}

/// The shared name map: cloning shares it. Names are stored lowercase and only ever hold
/// hostname characters (`a-z`, `0-9`, `-`, `_`, `.`), so a name read back can go into a
/// request line as it is.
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
    /// An empty map with `limits`.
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

    /// The address of `name`, handing out the next free one if it has none. A name looked up
    /// again keeps its address and its expiry moves to `now + ttl`.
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

    /// The name `ip` was handed out for, while that mapping lives.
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
    /// The next free offset after the cursor, wrapping around; offsets in use or still inside
    /// the TTL of their last name are skipped.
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

    /// Drops the least recently used name; its address stays retired until its expiry.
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

/// `name` lowercased without its trailing dot, when it is a hostname with something to proxy:
/// at most [`MAX_NAME_LEN`] long, at least one dot, labels of 1 to [`MAX_LABEL_LEN`] hostname
/// characters, and not `localhost` or under it.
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
