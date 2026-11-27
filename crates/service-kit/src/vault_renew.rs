//! Keeps a service's own Vault token alive (#819): per-service tokens have a finite TTL and nothing
//! renewed them. Renews at once, then at half of each reported lease (as Vault Agent does) with
//! `POST /v1/auth/token/renew-self`. The token never changes, so the caller keeps using the value it
//! started with. The token is never logged.

use std::future::Future;
use std::time::Duration;

use serde_json::Value;
use tokio::task::JoinHandle;

/// Never renew more often than this, whatever lease Vault reports.
pub const MIN_RENEW_INTERVAL: Duration = Duration::from_secs(30);
/// Never wait longer than this between renewals, so a long lease is still checked daily.
pub const MAX_RENEW_INTERVAL: Duration = Duration::from_secs(86_400);
/// Wait before trying again after a network error or a 5xx.
pub const RETRY_INTERVAL: Duration = Duration::from_secs(60);
/// Max time one renew call may take.
pub const RENEW_TIMEOUT: Duration = Duration::from_secs(5);

const RENEW_PATH: &str = "/v1/auth/token/renew-self";
const TOKEN_HEADER: &str = "X-Vault-Token";
const HTTP_BAD_REQUEST: u16 = 400;
const HTTP_FORBIDDEN: u16 = 403;

/// What one `renew-self` call came back with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenewReply {
    /// Vault renewed the token: the new lease in seconds and whether it may be renewed again.
    Renewed {
        /// `auth.lease_duration`.
        lease_secs: u64,
        /// `auth.renewable`.
        renewable: bool,
    },
    /// 400 or 403: the token is revoked, expired or may not renew itself.
    Rejected(u16),
    /// Vault was unreachable, answered 5xx or another status, or the reply had no lease.
    Transient(String),
}

/// What the loop does after a reply.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Next {
    /// Renew again after this delay.
    After(Duration),
    /// Give up: trying again cannot help.
    Stop(String),
}

/// The delay until the next renewal for a lease of `lease_secs`: half the lease, within
/// [`MIN_RENEW_INTERVAL`] and [`MAX_RENEW_INTERVAL`].
#[must_use]
pub fn next_renew_delay(lease_secs: u64) -> Duration {
    Duration::from_secs(lease_secs / 2).clamp(MIN_RENEW_INTERVAL, MAX_RENEW_INTERVAL)
}

/// Maps a reply to the next step. A transient failure retries after [`RETRY_INTERVAL`]; a rejected
/// or non-renewable token ends the loop.
#[must_use]
pub fn decide(reply: &RenewReply) -> Next {
    match reply {
        RenewReply::Renewed {
            renewable: false, ..
        } => Next::Stop("the token is not renewable".to_string()),
        RenewReply::Renewed { lease_secs, .. } => Next::After(next_renew_delay(*lease_secs)),
        RenewReply::Rejected(status) => Next::Stop(format!(
            "Vault answered {status}: the token is revoked, expired or may not renew itself"
        )),
        RenewReply::Transient(_) => Next::After(RETRY_INTERVAL),
    }
}

/// Reads `auth.lease_duration` and `auth.renewable` from a renew-self reply body.
fn parse_reply(body: &Value) -> RenewReply {
    let auth = &body["auth"];
    match (auth["lease_duration"].as_u64(), auth["renewable"].as_bool()) {
        (Some(lease_secs), Some(renewable)) => RenewReply::Renewed {
            lease_secs,
            renewable,
        },
        _ => RenewReply::Transient("the reply had no lease".to_string()),
    }
}

/// One `renew-self` call. `client` should not follow redirects (the token goes in a header).
pub async fn renew_self(client: &reqwest::Client, addr: &str, token: &str) -> RenewReply {
    let url = format!("{}{RENEW_PATH}", addr.trim_end_matches('/'));
    let sent = client
        .post(url)
        .header(TOKEN_HEADER, token)
        .timeout(RENEW_TIMEOUT)
        .send()
        .await;
    let res = match sent {
        Ok(res) => res,
        // The error text can carry the URL but never the header value.
        Err(_) => return RenewReply::Transient("Vault unreachable".to_string()),
    };
    let status = res.status().as_u16();
    if status == HTTP_BAD_REQUEST || status == HTTP_FORBIDDEN {
        return RenewReply::Rejected(status);
    }
    if !res.status().is_success() {
        return RenewReply::Transient(format!("Vault answered {status}"));
    }
    match res.json::<Value>().await {
        Ok(body) => parse_reply(&body),
        Err(_) => RenewReply::Transient("the reply had no lease".to_string()),
    }
}

/// Runs `call` now and after each delay until a reply says stop. Time is `tokio::time`, so tests
/// can pause it.
pub async fn renew_loop<F, Fut>(mut call: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = RenewReply>,
{
    loop {
        let reply = call().await;
        match decide(&reply) {
            Next::After(delay) => {
                match &reply {
                    RenewReply::Transient(why) => {
                        tracing::warn!(why = %why, "vault token renewal failed; retrying");
                    }
                    RenewReply::Renewed { lease_secs, .. } => {
                        tracing::debug!(lease_secs, "vault token renewed");
                    }
                    RenewReply::Rejected(_) => {}
                }
                tokio::time::sleep(delay).await;
            }
            Next::Stop(why) => {
                tracing::error!(why = %why, "vault token renewal stopped");
                return;
            }
        }
    }
}

/// Handle to a running renewal loop; dropping it stops the loop.
#[derive(Debug)]
pub struct TokenRenewal {
    task: JoinHandle<()>,
}

impl TokenRenewal {
    /// Stops renewing; a call in flight is dropped.
    pub fn stop(&self) {
        self.task.abort();
    }

    /// Whether the loop has ended (stopped, or the token cannot be renewed).
    #[must_use]
    pub fn is_finished(&self) -> bool {
        self.task.is_finished()
    }
}

impl Drop for TokenRenewal {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Starts keeping the Vault token `token` alive on the Vault at `addr`. Must run inside a tokio
/// runtime.
#[must_use]
pub fn spawn(client: reqwest::Client, addr: String, token: String) -> TokenRenewal {
    let task = tokio::spawn(async move {
        renew_loop(|| renew_self(&client, &addr, &token)).await;
    });
    TokenRenewal { task }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    const TOKEN: &str = "hvs.super-secret-token";

    fn renewed(lease_secs: u64) -> RenewReply {
        RenewReply::Renewed {
            lease_secs,
            renewable: true,
        }
    }

    #[test]
    fn renews_at_half_the_lease() {
        assert_eq!(next_renew_delay(3_600), Duration::from_secs(1_800));
    }

    #[test]
    fn short_lease_is_clamped_to_the_minimum() {
        assert_eq!(next_renew_delay(10), MIN_RENEW_INTERVAL);
        assert_eq!(next_renew_delay(0), MIN_RENEW_INTERVAL);
    }

    #[test]
    fn long_lease_is_clamped_to_the_maximum() {
        assert_eq!(next_renew_delay(u64::MAX), MAX_RENEW_INTERVAL);
    }

    #[test]
    fn decide_retries_transient_failures() {
        assert_eq!(
            decide(&RenewReply::Transient("x".into())),
            Next::After(RETRY_INTERVAL)
        );
    }

    #[test]
    fn decide_stops_on_rejection_and_on_non_renewable() {
        assert!(matches!(decide(&RenewReply::Rejected(403)), Next::Stop(_)));
        assert!(matches!(decide(&RenewReply::Rejected(400)), Next::Stop(_)));
        let reply = RenewReply::Renewed {
            lease_secs: 3_600,
            renewable: false,
        };
        assert!(matches!(decide(&reply), Next::Stop(_)));
    }

    #[test]
    fn parse_reply_needs_both_fields() {
        let ok = serde_json::json!({"auth": {"lease_duration": 3600, "renewable": true}});
        assert_eq!(parse_reply(&ok), renewed(3_600));
        for bad in [
            serde_json::json!({}),
            serde_json::json!({"auth": null}),
            serde_json::json!({"auth": {"lease_duration": "3600", "renewable": true}}),
            serde_json::json!({"auth": {"lease_duration": 3600}}),
        ] {
            assert!(matches!(parse_reply(&bad), RenewReply::Transient(_)));
        }
    }

    /// Scripted replies; records the time of each call relative to the start.
    fn scripted(
        replies: Vec<RenewReply>,
    ) -> (
        impl FnMut() -> std::future::Ready<RenewReply>,
        Arc<Mutex<Vec<Duration>>>,
    ) {
        let queue = Arc::new(Mutex::new(VecDeque::from(replies)));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let start = tokio::time::Instant::now();
        let seen = calls.clone();
        let call = move || {
            seen.lock().unwrap().push(start.elapsed());
            let next = queue.lock().unwrap().pop_front();
            std::future::ready(next.expect("unexpected extra call"))
        };
        (call, calls)
    }

    #[tokio::test(start_paused = true)]
    async fn loop_renews_now_then_at_half_of_each_lease_then_stops_on_403() {
        let (call, calls) = scripted(vec![
            renewed(3_600),
            renewed(600),
            RenewReply::Rejected(403),
        ]);
        renew_loop(call).await;
        let at = calls.lock().unwrap().clone();
        assert_eq!(
            at,
            [
                Duration::ZERO,
                Duration::from_secs(1_800),
                Duration::from_secs(1_800 + 300)
            ]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn loop_retries_after_a_transient_failure_and_recovers() {
        let (call, calls) = scripted(vec![
            RenewReply::Transient("Vault unreachable".into()),
            RenewReply::Transient("Vault answered 503".into()),
            renewed(3_600),
            RenewReply::Rejected(400),
        ]);
        renew_loop(call).await;
        let at = calls.lock().unwrap().clone();
        assert_eq!(
            at,
            [
                Duration::ZERO,
                RETRY_INTERVAL,
                RETRY_INTERVAL * 2,
                RETRY_INTERVAL * 2 + Duration::from_secs(1_800)
            ]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn loop_stops_when_the_token_is_not_renewable() {
        let (call, calls) = scripted(vec![RenewReply::Renewed {
            lease_secs: 3_600,
            renewable: false,
        }]);
        renew_loop(call).await;
        assert_eq!(calls.lock().unwrap().len(), 1);
    }

    /// A mocked Vault on a loopback port: answers every request with `status` and `body`, and
    /// records `(method, path, X-Vault-Token)` of each.
    async fn mock_vault(
        status: u16,
        body: &str,
    ) -> (String, Arc<Mutex<Vec<(String, String, String)>>>) {
        use axum::http::{HeaderMap, Method, StatusCode, Uri};
        let seen = Arc::new(Mutex::new(Vec::new()));
        let record = seen.clone();
        let body = body.to_string();
        let app = axum::Router::new().fallback(move |m: Method, u: Uri, h: HeaderMap| {
            let (record, body) = (record.clone(), body.clone());
            async move {
                let token = h
                    .get("x-vault-token")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                record
                    .lock()
                    .unwrap()
                    .push((m.to_string(), u.path().to_string(), token));
                (StatusCode::from_u16(status).unwrap(), body)
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = format!("http://{}/", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });
        (addr, seen)
    }

    fn client() -> reqwest::Client {
        crate::http_client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
    }

    #[tokio::test]
    async fn renew_self_posts_the_token_and_reads_the_lease() {
        let body = r#"{"auth":{"lease_duration":3600,"renewable":true}}"#;
        let (addr, seen) = mock_vault(200, body).await;
        assert_eq!(renew_self(&client(), &addr, TOKEN).await, renewed(3_600));
        let seen = seen.lock().unwrap();
        assert_eq!(
            *seen,
            [(
                "POST".to_string(),
                RENEW_PATH.to_string(),
                TOKEN.to_string()
            )]
        );
    }

    #[tokio::test]
    async fn renew_self_maps_statuses() {
        for status in [400, 403] {
            let (addr, _) = mock_vault(status, "{}").await;
            assert_eq!(
                renew_self(&client(), &addr, TOKEN).await,
                RenewReply::Rejected(status)
            );
        }
        let (addr, _) = mock_vault(503, "{}").await;
        assert!(matches!(
            renew_self(&client(), &addr, TOKEN).await,
            RenewReply::Transient(_)
        ));
        let (addr, _) = mock_vault(200, "not json").await;
        assert!(matches!(
            renew_self(&client(), &addr, TOKEN).await,
            RenewReply::Transient(_)
        ));
    }

    #[tokio::test]
    async fn renew_self_on_an_unreachable_vault_is_transient_and_hides_the_token() {
        let reply = renew_self(&client(), "http://127.0.0.1:1", TOKEN).await;
        let RenewReply::Transient(why) = reply else {
            panic!("expected a transient failure");
        };
        assert!(!why.contains(TOKEN));
    }

    #[tokio::test]
    async fn spawn_renews_at_once_and_dropping_the_handle_stops_it() {
        let body = r#"{"auth":{"lease_duration":3600,"renewable":true}}"#;
        let (addr, seen) = mock_vault(200, body).await;
        let renewal = spawn(client(), addr, TOKEN.to_string());
        for _ in 0..200 {
            if !seen.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(seen.lock().unwrap().len(), 1);
        assert!(!renewal.is_finished());
        let task = renewal.task.abort_handle();
        drop(renewal);
        for _ in 0..200 {
            if task.is_finished() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(task.is_finished());
    }
}
