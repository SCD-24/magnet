//! Bidirectional byte pump with full close and an optional shared idle timeout.

use std::io;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::time::{sleep_until, timeout, Instant};

/// Copy buffer size per direction.
const PUMP_BUF_BYTES: usize = 16 * 1024;
/// Upper bound on the best-effort `shutdown()` of each writer at teardown.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(1);

/// Instant of the last byte moved in either direction, shared by both
/// directions and the idle watcher.
struct Activity {
    start: Instant,
    last_ms: AtomicU64,
}

impl Activity {
    fn new() -> Self {
        Self {
            start: Instant::now(),
            last_ms: AtomicU64::new(0),
        }
    }

    fn touch(&self) {
        let ms = u64::try_from(self.start.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.last_ms.store(ms, Ordering::Relaxed);
    }

    fn last(&self) -> Instant {
        self.start + Duration::from_millis(self.last_ms.load(Ordering::Relaxed))
    }
}

/// Why a pump stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PumpCause {
    /// Side `a` reached EOF.
    AEof,
    /// Side `b` reached EOF.
    BEof,
    /// A read or write failed on either side.
    Error,
    /// No byte moved in either direction for the idle window.
    Idle,
}

/// Outcome of a [`pump`] run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PumpEnd {
    /// Bytes copied from `a` to `b`.
    pub up: u64,
    /// Bytes copied from `b` to `a`.
    pub down: u64,
    /// What ended the pump.
    pub cause: PumpCause,
}

/// Copies bytes both ways between `a` and `b` until the first EOF, IO error,
/// or idle expiry, then closes BOTH sides (unlike `copy_bidirectional`, which
/// only half-closes). Any byte moved in either direction resets the idle
/// timer; `idle = None` disables it.
pub async fn pump<A, B>(a: A, b: B, idle: Option<Duration>) -> PumpEnd
where
    A: AsyncRead + AsyncWrite + Unpin,
    B: AsyncRead + AsyncWrite + Unpin,
{
    let (mut ar, mut aw) = tokio::io::split(a);
    let (mut br, mut bw) = tokio::io::split(b);
    let (up, down) = (AtomicU64::new(0), AtomicU64::new(0));
    let activity = Activity::new();
    let cause = tokio::select! {
        c = copy_dir(&mut ar, &mut bw, &up, &activity, PumpCause::AEof) => c,
        c = copy_dir(&mut br, &mut aw, &down, &activity, PumpCause::BEof) => c,
        () = idle_watch(idle, &activity) => PumpCause::Idle,
    };
    close(&mut aw).await;
    close(&mut bw).await;
    PumpEnd {
        up: up.load(Ordering::Relaxed),
        down: down.load(Ordering::Relaxed),
        cause,
    }
}

async fn copy_dir<R, W>(
    r: &mut R,
    w: &mut W,
    moved: &AtomicU64,
    activity: &Activity,
    eof: PumpCause,
) -> PumpCause
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buf = vec![0u8; PUMP_BUF_BYTES];
    loop {
        match r.read(&mut buf).await {
            Ok(0) => return eof,
            Ok(n) => {
                if w.write_all(&buf[..n]).await.is_err() {
                    return PumpCause::Error;
                }
                moved.fetch_add(n as u64, Ordering::Relaxed);
                activity.touch();
            }
            Err(_) => return PumpCause::Error,
        }
    }
}

/// Resolves once a full `idle` window has passed since the last activity.
async fn idle_watch(idle: Option<Duration>, activity: &Activity) {
    let Some(window) = idle else {
        return std::future::pending().await;
    };
    loop {
        let deadline = activity.last() + window;
        sleep_until(deadline).await;
        if activity.last() + window <= Instant::now() {
            return;
        }
    }
}

async fn close<W: AsyncWrite + Unpin>(w: &mut W) {
    let _: Result<io::Result<()>, _> = timeout(SHUTDOWN_GRACE, w.shutdown()).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    const IDLE: Duration = Duration::from_secs(10);
    const CHUNK_EVERY: Duration = Duration::from_secs(4);
    const CHUNKS: u32 = 6;
    const BUF: usize = 1024;

    fn assert_send<T: Send>(_: T) {}

    #[test]
    fn pump_future_is_send_for_send_streams() {
        assert_send(pump(duplex(BUF).0, duplex(BUF).0, None));
    }

    #[tokio::test(start_paused = true)]
    async fn half_close_on_a_peer_closes_b_peer() {
        let (a, mut a_peer) = duplex(BUF);
        let (b, mut b_peer) = duplex(BUF);
        a_peer.write_all(b"hi").await.unwrap();
        a_peer.shutdown().await.unwrap();
        let end = pump(a, b, None).await;
        assert_eq!(end.cause, PumpCause::AEof);
        assert_eq!(end.up, 2);
        let mut got = Vec::new();
        b_peer.read_to_end(&mut got).await.unwrap();
        assert_eq!(got, b"hi");
    }

    #[tokio::test(start_paused = true)]
    async fn b_eof_closes_a_peer() {
        let (a, mut a_peer) = duplex(BUF);
        let (b, mut b_peer) = duplex(BUF);
        b_peer.shutdown().await.unwrap();
        let end = pump(a, b, None).await;
        assert_eq!(end.cause, PumpCause::BEof);
        let mut got = Vec::new();
        a_peer.read_to_end(&mut got).await.unwrap();
        assert_eq!(got.len(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn one_way_traffic_outlives_idle_window() {
        let (a, mut a_peer) = duplex(BUF);
        let (b, mut b_peer) = duplex(BUF);
        let sender = tokio::spawn(async move {
            for _ in 0..CHUNKS {
                a_peer.write_all(b"x").await.unwrap();
                tokio::time::sleep(CHUNK_EVERY).await;
            }
            a_peer.shutdown().await.unwrap();
        });
        let drain = tokio::spawn(async move {
            let mut sink = Vec::new();
            b_peer.read_to_end(&mut sink).await.unwrap();
            sink.len()
        });
        let started = Instant::now();
        let end = pump(a, b, Some(IDLE)).await;
        sender.await.unwrap();
        assert!(started.elapsed() > IDLE);
        assert_eq!(end.cause, PumpCause::AEof);
        assert_eq!(drain.await.unwrap(), CHUNKS as usize);
    }

    #[tokio::test(start_paused = true)]
    async fn idle_is_measured_from_last_activity() {
        const FIRST_BYTE_AT: Duration = Duration::from_secs(1);
        const SLACK: Duration = Duration::from_millis(100);
        let (a, mut a_peer) = duplex(BUF);
        let (b, b_peer) = duplex(BUF);
        tokio::spawn(async move {
            tokio::time::sleep(FIRST_BYTE_AT).await;
            a_peer.write_all(b"x").await.unwrap();
            let _keep = b_peer;
            std::future::pending::<()>().await;
        });
        let started = Instant::now();
        let end = pump(a, b, Some(IDLE)).await;
        let elapsed = started.elapsed();
        assert_eq!(end.cause, PumpCause::Idle);
        assert_eq!(end.up, 1);
        assert!(elapsed >= FIRST_BYTE_AT + IDLE, "{elapsed:?}");
        assert!(elapsed <= FIRST_BYTE_AT + IDLE + SLACK, "{elapsed:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn silent_stream_closes_at_idle() {
        let (a, _a_peer) = duplex(BUF);
        let (b, _b_peer) = duplex(BUF);
        let started = Instant::now();
        let end = pump(a, b, Some(IDLE)).await;
        assert_eq!(end.cause, PumpCause::Idle);
        assert_eq!((end.up, end.down), (0, 0));
        assert_eq!(started.elapsed(), IDLE);
    }
}
