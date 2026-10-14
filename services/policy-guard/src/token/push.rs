//! Pushing the public key set to the egress proxy.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use super::{unix_now, Keyring, SharedKeyring};
use crate::clients::{ClientError, KeyDistribution};

/// Longest a single `PublishKeys` call may take before it counts as a failure.
pub const PUSH_TIMEOUT: Duration = Duration::from_secs(10);

/// Pushes the current unexpired key set once; returns the accepted count.
pub async fn push_once(
    dist: &dyn KeyDistribution,
    keyring: &Keyring,
    now: u64,
) -> Result<u32, ClientError> {
    dist.publish_keys(keyring.key_set(now)).await
}

/// [`push_once`] bounded by `limit`; a timeout is an `Unavailable` failure.
pub async fn push_bounded(
    dist: &dyn KeyDistribution,
    keyring: &Keyring,
    now: u64,
    limit: Duration,
) -> Result<u32, ClientError> {
    tokio::time::timeout(limit, push_once(dist, keyring, now))
        .await
        .unwrap_or_else(|_| Err(ClientError::Unavailable("publish timed out".into())))
}

/// Delay before the next push: `interval` after success, doubling backoff after failure.
#[must_use]
pub fn next_delay(
    failed_before: Option<Duration>,
    ok: bool,
    interval: Duration,
    (min, max): (Duration, Duration),
) -> Duration {
    if ok {
        return interval;
    }
    failed_before.map_or(min, |d| (d * 2).min(max))
}

/// Pushes at startup and then forever on a timer, reloading `key_dir` before each push so
/// rotation is picked up (a failed reload keeps the previous keyring). Failures back off
/// but never stop signing.
pub async fn run_push_loop(
    dist: Arc<dyn KeyDistribution>,
    keyring: SharedKeyring,
    key_dir: PathBuf,
    interval: Duration,
    backoff: (Duration, Duration),
) {
    let mut delay: Option<Duration> = None;
    loop {
        if let Err(e) = keyring.reload(&key_dir) {
            tracing::warn!(error = %e, "key reload failed; keeping previous keyring");
        }
        let ring = keyring.current();
        let ok = match push_bounded(dist.as_ref(), &ring, unix_now(), PUSH_TIMEOUT).await {
            Ok(accepted) => {
                tracing::info!(accepted, "execution-token keys pushed");
                true
            }
            Err(e) => {
                tracing::warn!(error = ?e, "key push failed; will retry");
                false
            }
        };
        let wait = next_delay(delay, ok, interval, backoff);
        delay = if ok { None } else { Some(wait) };
        tokio::time::sleep(wait).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Hangs;

    #[async_trait::async_trait]
    impl KeyDistribution for Hangs {
        async fn publish_keys(
            &self,
            _: guard_proto::guard::v1::KeySet,
        ) -> Result<u32, ClientError> {
            std::future::pending().await
        }
    }

    #[tokio::test]
    async fn hung_publish_times_out_as_failure() {
        let ring = Keyring::new(vec![]);
        let r = push_bounded(&Hangs, &ring, 0, Duration::ZERO).await;
        assert!(matches!(r, Err(ClientError::Unavailable(_))));
    }

    #[test]
    fn backoff_doubles_and_caps() {
        let b = (Duration::from_secs(1), Duration::from_secs(5));
        let i = Duration::from_secs(60);
        let d1 = next_delay(None, false, i, b);
        let d2 = next_delay(Some(d1), false, i, b);
        let d3 = next_delay(Some(d2), false, i, b);
        let d4 = next_delay(Some(d3), false, i, b);
        assert_eq!([d1, d2, d3, d4].map(|d| d.as_secs()), [1, 2, 4, 5]);
        assert_eq!(next_delay(Some(d4), true, i, b), i);
    }
}
