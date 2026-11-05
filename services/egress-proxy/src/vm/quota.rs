//! Per-VM limits: concurrent connections and bytes in a rolling 24 h window.
//! Counters are in-memory per proxy process and reset on restart.

use std::collections::HashMap;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

use crate::decision::{ReasonCode, VM_BYTE_BUDGET, VM_CONNECTION_CAP};

/// Number of buckets in the byte window.
const BUCKET_COUNT: usize = 24;
/// [`BUCKET_COUNT`] as a bucket-hour span.
const BUCKETS: u64 = BUCKET_COUNT as u64;
/// Width of one bucket (one hour).
const BUCKET_SECS: u64 = 3_600;

/// Monotonic time since an arbitrary origin; injectable for tests.
pub type Clock = Arc<dyn Fn() -> Duration + Send + Sync>;

/// The process clock: time since this call.
#[must_use]
pub fn monotonic() -> Clock {
    let origin = Instant::now();
    Arc::new(move || origin.elapsed())
}

/// One VM's usage: open connections and `(hour, bytes)` buckets.
#[derive(Default)]
struct Usage {
    conns: usize,
    buckets: [(u64, u64); BUCKET_COUNT],
}

impl Usage {
    fn total(&self, hour: u64) -> u64 {
        self.buckets
            .iter()
            .filter(|(h, _)| h + BUCKETS > hour)
            .fold(0, |sum, (_, b)| sum.saturating_add(*b))
    }

    fn add(&mut self, hour: u64, n: u64) {
        let index = usize::try_from(hour % BUCKETS).unwrap_or_default();
        let bucket = &mut self.buckets[index];
        if bucket.0 != hour {
            *bucket = (hour, 0);
        }
        bucket.1 = bucket.1.saturating_add(n);
    }

    fn idle(&self, hour: u64) -> bool {
        self.conns == 0 && self.total(hour) == 0
    }
}

#[derive(Default)]
struct Table {
    vms: HashMap<String, Usage>,
    swept: u64,
}

/// Per-VM connection and byte limits, keyed by the preamble `vm_id`.
pub struct VmQuota {
    max_conns: usize,
    budget: u64,
    clock: Clock,
    table: Mutex<Table>,
}

impl VmQuota {
    /// Limits of `max_conns` open connections and `budget` bytes per window.
    #[must_use]
    pub fn new(max_conns: usize, budget: u64, clock: Clock) -> Self {
        Self {
            max_conns,
            budget,
            clock,
            table: Mutex::default(),
        }
    }

    fn hour(&self) -> u64 {
        (self.clock)().as_secs() / BUCKET_SECS
    }

    fn lock(&self) -> MutexGuard<'_, Table> {
        self.table.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Takes a connection slot for `vm_id`, released when the slot drops.
    ///
    /// # Errors
    /// `vm_byte_budget` once the window total reached the budget, else
    /// `vm_connection_cap` when `vm_id` already holds the maximum.
    pub fn try_acquire(self: &Arc<Self>, vm_id: &str) -> Result<VmSlot, ReasonCode> {
        let hour = self.hour();
        let mut table = self.lock();
        if table.swept != hour {
            table.vms.retain(|_, u| !u.idle(hour));
            table.swept = hour;
        }
        let usage = table.vms.entry(vm_id.to_owned()).or_default();
        if usage.total(hour) >= self.budget {
            return Err(VM_BYTE_BUDGET);
        }
        if usage.conns >= self.max_conns {
            return Err(VM_CONNECTION_CAP);
        }
        usage.conns += 1;
        Ok(VmSlot {
            quota: self.clone(),
            vm_id: vm_id.to_owned(),
        })
    }

    /// Number of VMs currently tracked.
    #[must_use]
    pub fn tracked(&self) -> usize {
        self.lock().vms.len()
    }

    fn charge(&self, vm_id: &str, n: u64) -> bool {
        let hour = self.hour();
        let mut table = self.lock();
        let usage = table.vms.entry(vm_id.to_owned()).or_default();
        usage.add(hour, n);
        usage.total(hour) <= self.budget
    }

    fn release(&self, vm_id: &str) {
        let hour = self.hour();
        let mut table = self.lock();
        let Some(usage) = table.vms.get_mut(vm_id) else {
            return;
        };
        usage.conns = usage.conns.saturating_sub(1);
        if usage.idle(hour) {
            table.vms.remove(vm_id);
        }
    }
}

/// One open connection of a VM; dropping it frees the slot.
pub struct VmSlot {
    quota: Arc<VmQuota>,
    vm_id: String,
}

impl VmSlot {
    /// Counts `n` bytes; false once the window total is over the budget.
    #[must_use]
    pub fn charge(&self, n: u64) -> bool {
        self.quota.charge(&self.vm_id, n)
    }
}

impl Drop for VmSlot {
    fn drop(&mut self) {
        self.quota.release(&self.vm_id);
    }
}

/// A tunnel's slot plus whether the budget or the gate cut it.
pub struct TunnelMeter {
    slot: VmSlot,
    cut: AtomicBool,
    severed: OnceLock<&'static str>,
}

impl TunnelMeter {
    /// Meters a tunnel holding `slot`.
    #[must_use]
    pub fn new(slot: VmSlot) -> Self {
        Self {
            slot,
            cut: AtomicBool::new(false),
            severed: OnceLock::new(),
        }
    }

    /// Fails every later read and write, which ends the tunnel with its byte counts intact.
    pub fn sever(&self, cause: &'static str) {
        let _ = self.severed.set(cause);
    }

    /// Why the tunnel was severed, if it was.
    #[must_use]
    pub fn severed(&self) -> Option<&'static str> {
        self.severed.get().copied()
    }

    fn severed_error(&self) -> Option<io::Error> {
        self.severed().map(io::Error::other)
    }

    /// True once a read was refused because the budget is spent.
    #[must_use]
    pub fn was_cut(&self) -> bool {
        self.cut.load(Ordering::Relaxed)
    }
}

/// Stream adapter charging every byte read to a [`TunnelMeter`]; a read
/// that crosses the budget fails, which ends the tunnel.
pub struct Metered<S> {
    inner: S,
    meter: Arc<TunnelMeter>,
}

impl<S> Metered<S> {
    /// Wraps `inner`.
    pub fn new(inner: S, meter: Arc<TunnelMeter>) -> Self {
        Self { inner, meter }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Metered<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if let Some(e) = self.meter.severed_error() {
            return Poll::Ready(Err(e));
        }
        let before = buf.filled().len();
        let polled = Pin::new(&mut self.inner).poll_read(cx, buf);
        let read = u64::try_from(buf.filled().len() - before).unwrap_or(u64::MAX);
        if read > 0 && !self.meter.slot.charge(read) {
            self.meter.cut.store(true, Ordering::Relaxed);
            return Poll::Ready(Err(io::Error::other("vm byte budget spent")));
        }
        polled
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Metered<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if let Some(e) = self.meter.severed_error() {
            return Poll::Ready(Err(e));
        }
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}
