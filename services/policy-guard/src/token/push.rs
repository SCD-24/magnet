//! Pushing the public key set to the egress proxy.

use std::sync::Arc;
use std::time::Duration;

use super::{unix_now, Keyring};
use crate::clients::{ClientError, KeyDistribution};

/// Pushes the current unexpired key set once; returns the accepted count.
pub async fn push_once(
    dist: &dyn KeyDistribution,
    keyring: &Keyring,
    now: u64,
) -> Result<u32, ClientError> {
    dist.publish_keys(keyring.key_set(now)).await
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

/// Pushes at startup and then forever on a timer; failures back off but never stop signing.
pub async fn run_push_loop(
    dist: Arc<dyn KeyDistribution>,
    keyring: Arc<Keyring>,
    interval: Duration,
    backoff: (Duration, Duration),
) {
    let mut delay: Option<Duration> = None;
    loop {
        let ok = match push_once(dist.as_ref(), &keyring, unix_now()).await {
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
