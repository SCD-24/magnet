use std::time::Duration;

use async_trait::async_trait;
use tokio::net::UnixStream;

pub const READY_SECS_ENV: &str = "VM_DAEMON_DESKTOP_READY_SECS";
pub const DEFAULT_READY_SECS: u64 = 20;
pub const POLL_INTERVAL: Duration = Duration::from_millis(200);

#[async_trait]
pub trait SocketProbe: Send + Sync {
    async fn accepts(&self, path: &str) -> bool;
    async fn pause(&self, dur: Duration);
}

#[derive(Debug, Default)]
pub struct UnixProbe;

#[async_trait]
impl SocketProbe for UnixProbe {
    async fn accepts(&self, path: &str) -> bool {
        UnixStream::connect(path).await.is_ok()
    }

    async fn pause(&self, dur: Duration) {
        tokio::time::sleep(dur).await;
    }
}

#[must_use]
pub fn ready_timeout(raw: Option<&str>) -> Duration {
    let secs = match raw.map(|v| (v, v.trim().parse::<u64>())) {
        None => DEFAULT_READY_SECS,
        Some((_, Ok(secs))) if secs >= 1 => secs,
        Some((bad, _)) => {
            tracing::warn!(
                var = READY_SECS_ENV,
                value = bad,
                default_secs = DEFAULT_READY_SECS,
                "invalid desktop ready cap: using the default"
            );
            DEFAULT_READY_SECS
        }
    };
    Duration::from_secs(secs)
}

pub async fn wait_ready(probe: &dyn SocketProbe, path: &str, cap: Duration) -> Option<Duration> {
    let mut waited = Duration::ZERO;
    loop {
        if probe.accepts(path).await {
            return Some(waited);
        }
        if waited >= cap {
            return None;
        }
        probe.pause(POLL_INTERVAL).await;
        waited += POLL_INTERVAL;
    }
}

#[cfg(test)]
pub(crate) mod fake {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use super::{async_trait, Duration, SocketProbe};

    #[derive(Debug)]
    pub(crate) struct FakeProbe {
        ready_after: usize,
        polls: AtomicUsize,
    }

    impl FakeProbe {
        pub(crate) fn ready_after(ready_after: usize) -> Arc<Self> {
            Arc::new(Self {
                ready_after,
                polls: AtomicUsize::new(0),
            })
        }

        pub(crate) fn never() -> Arc<Self> {
            Self::ready_after(usize::MAX)
        }

        pub(crate) fn polls(&self) -> usize {
            self.polls.load(Ordering::SeqCst)
        }
    }

    #[async_trait]
    impl SocketProbe for FakeProbe {
        async fn accepts(&self, _path: &str) -> bool {
            self.polls.fetch_add(1, Ordering::SeqCst) >= self.ready_after
        }

        async fn pause(&self, _dur: Duration) {}
    }
}

#[cfg(test)]
mod tests {
    use super::fake::FakeProbe;
    use super::*;

    const CAP: Duration = Duration::from_secs(20);

    #[tokio::test]
    async fn a_socket_that_answers_at_once_costs_one_connect_and_no_wait() {
        let probe = FakeProbe::ready_after(0);
        assert_eq!(wait_ready(&*probe, "/s", CAP).await, Some(Duration::ZERO));
        assert_eq!(probe.polls(), 1);
    }

    #[tokio::test]
    async fn a_slow_socket_is_polled_until_it_answers() {
        let probe = FakeProbe::ready_after(3);
        let waited = wait_ready(&*probe, "/s", CAP).await;
        assert_eq!(waited, Some(POLL_INTERVAL * 3));
        assert_eq!(probe.polls(), 4);
    }

    #[tokio::test]
    async fn a_socket_that_never_answers_gives_up_at_the_cap() {
        let probe = FakeProbe::never();
        assert_eq!(wait_ready(&*probe, "/s", CAP).await, None);
        let polls = CAP.as_millis() / POLL_INTERVAL.as_millis() + 1;
        assert_eq!(probe.polls() as u128, polls);
    }

    #[derive(Default)]
    struct WarnLog(std::sync::Arc<std::sync::Mutex<Vec<String>>>);

    impl tracing::field::Visit for WarnLog {
        fn record_debug(&mut self, f: &tracing::field::Field, v: &dyn std::fmt::Debug) {
            self.0.lock().unwrap().push(format!("{}={v:?}", f.name()));
        }
    }

    struct Capture(std::sync::Arc<std::sync::Mutex<Vec<String>>>);

    impl tracing::Subscriber for Capture {
        fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
            true
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn event(&self, e: &tracing::Event<'_>) {
            if *e.metadata().level() == tracing::Level::WARN {
                e.record(&mut WarnLog(self.0.clone()));
            }
        }
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
    }

    fn timeout_and_warnings(raw: Option<&str>) -> (Duration, Vec<String>) {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let cap = tracing::subscriber::with_default(Capture(seen.clone()), || ready_timeout(raw));
        let fields = seen.lock().unwrap().clone();
        (cap, fields)
    }

    #[test]
    fn the_cap_is_whole_seconds_of_at_least_one_else_the_default() {
        let default = Duration::from_secs(DEFAULT_READY_SECS);
        assert_eq!(timeout_and_warnings(None), (default, vec![]));
        assert_eq!(
            timeout_and_warnings(Some(" 5 ")),
            (Duration::from_secs(5), vec![])
        );
        for bad in ["0", "-3", "30s", "soon", ""] {
            let (cap, warned) = timeout_and_warnings(Some(bad));
            assert_eq!(cap, default, "{bad:?}");
            let joined = warned.join(" ");
            assert!(joined.contains(READY_SECS_ENV), "{bad:?}: {joined}");
            assert!(joined.contains(&format!("{bad:?}")), "{bad:?}: {joined}");
        }
    }

    #[tokio::test]
    async fn a_zero_cap_still_tries_the_socket_once() {
        let probe = FakeProbe::never();
        assert_eq!(wait_ready(&*probe, "/s", Duration::ZERO).await, None);
        assert_eq!(probe.polls(), 1);
    }
}
