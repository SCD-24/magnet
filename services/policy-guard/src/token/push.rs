//! Pushing the public key set to the egress proxy.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use exec_token::SigningKey;

use super::{sign_key_set, unix_now, Keyring, SharedKeyring};
use crate::clients::{ClientError, KeyDistribution};

/// Longest a single `PublishKeys` call may take before it counts as a failure.
pub const PUSH_TIMEOUT: Duration = Duration::from_secs(10);

/// Pushes the current unexpired key set once, signed with `root` when one is configured (a
/// signing failure pushes it unsigned); returns the accepted count.
pub async fn push_once(
    dist: &dyn KeyDistribution,
    keyring: &Keyring,
    root: Option<&SigningKey>,
    now: u64,
) -> Result<u32, ClientError> {
    let mut set = keyring.key_set(now);
    if let Some(root) = root {
        match sign_key_set(root, &set, now) {
            Ok(signed) => set.signed_key_set = signed,
            Err(e) => tracing::error!(error = %e, "key set signing failed; pushing unsigned"),
        }
    }
    dist.publish_keys(set).await
}

/// [`push_once`] bounded by `limit`; a timeout is an `Unavailable` failure.
pub async fn push_bounded(
    dist: &dyn KeyDistribution,
    keyring: &Keyring,
    root: Option<&SigningKey>,
    now: u64,
    limit: Duration,
) -> Result<u32, ClientError> {
    tokio::time::timeout(limit, push_once(dist, keyring, root, now))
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
/// but never stop signing. `target` names the receiver in log lines so loops are distinguishable.
/// Every push re-signs the set with `root` (fresh `iat`) when one is configured.
pub async fn run_push_loop(
    target: &'static str,
    dist: Arc<dyn KeyDistribution>,
    keyring: SharedKeyring,
    root: Option<Arc<SigningKey>>,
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
        let ok = match push_bounded(
            dist.as_ref(),
            &ring,
            root.as_deref(),
            unix_now(),
            PUSH_TIMEOUT,
        )
        .await
        {
            Ok(accepted) => {
                tracing::info!(
                    target_name = target,
                    accepted,
                    "execution-token keys pushed"
                );
                true
            }
            Err(e) => {
                tracing::warn!(target_name = target, error = ?e, "key push failed; will retry");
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
        let r = push_bounded(&Hangs, &ring, None, 0, Duration::ZERO).await;
        assert!(matches!(r, Err(ClientError::Unavailable(_))));
    }

    #[derive(Default)]
    struct Records(std::sync::Mutex<Vec<guard_proto::guard::v1::KeySet>>);

    #[async_trait::async_trait]
    impl KeyDistribution for Records {
        async fn publish_keys(
            &self,
            set: guard_proto::guard::v1::KeySet,
        ) -> Result<u32, ClientError> {
            let n = u32::try_from(set.keys.len()).unwrap();
            self.0.lock().unwrap().push(set);
            Ok(n)
        }
    }

    fn ring() -> Keyring {
        Keyring::new(vec![super::super::LoadedKey {
            signing: SigningKey::from_secret_bytes("k1", &[4u8; 32]).unwrap(),
            not_before: 0,
            not_after: 99_999,
        }])
    }

    #[tokio::test]
    async fn push_with_root_carries_a_signed_set_listing_the_same_keys() {
        let root = SigningKey::generate(exec_token::KEY_SET_ROOT_KID);
        let dist = Records::default();
        assert_eq!(
            push_once(&dist, &ring(), Some(&root), 1000).await.unwrap(),
            1
        );
        let sent = dist.0.lock().unwrap().pop().unwrap();
        assert_ne!(sent.signed_key_set, "");
        let (claims, _) =
            exec_token::verify_key_set(&sent.signed_key_set, &root.public_key_bytes(), 1000)
                .unwrap();
        let signed: Vec<_> = claims.keys.iter().map(|k| k.kid.as_str()).collect();
        let plain: Vec<_> = sent.keys.iter().map(|k| k.kid.as_str()).collect();
        assert_eq!(signed, plain);
    }

    #[tokio::test]
    async fn push_without_root_is_unsigned() {
        let dist = Records::default();
        push_once(&dist, &ring(), None, 1000).await.unwrap();
        assert_eq!(dist.0.lock().unwrap()[0].signed_key_set, "");
    }

    #[tokio::test]
    async fn signing_failure_pushes_unsigned() {
        let wrong_kid = SigningKey::generate("not-the-root");
        let dist = Records::default();
        assert_eq!(
            push_once(&dist, &ring(), Some(&wrong_kid), 1000)
                .await
                .unwrap(),
            1
        );
        assert_eq!(dist.0.lock().unwrap()[0].signed_key_set, "");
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
