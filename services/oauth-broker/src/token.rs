//! Token endpoint client: the authorization code exchange and the refresh grant.
//! Answers are read for tokens only; no body ever reaches a log or an error.

use std::collections::HashMap;
use std::fmt;
use std::time::Duration;

use reqwest::header::ACCEPT;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use tonic::Status;

use crate::grpc::is_key;
use crate::provider::Provider;
use crate::refresh::{RefreshError, Refreshed, TokenRefresher};

/// Timeout for token endpoint requests.
const TOKEN_TIMEOUT: Duration = Duration::from_secs(10);
/// Media type asked of the token endpoint; GitHub answers form-encoded otherwise.
pub const JSON_MEDIA_TYPE: &str = "application/json";
const TOKEN_REFUSED: &str = "token_exchange_refused";
/// OAuth error (RFC 6749 5.2) of a refresh token the provider no longer accepts.
const INVALID_GRANT: &str = "invalid_grant";
/// Error GitHub answers, with HTTP 200, for a refresh token it no longer accepts.
const BAD_REFRESH_TOKEN: &str = "bad_refresh_token";

/// A secret string: a token, code, verifier or client secret. `Debug` never prints it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Secret(pub String);

impl Secret {
    /// The secret itself; only for sending it where it belongs.
    #[must_use]
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

/// Exchanges an authorization code for tokens.
#[tonic::async_trait]
pub trait TokenExchange: Send + Sync {
    /// Redeems `code` with its PKCE `verifier` at the token endpoint of `p`.
    async fn exchange(
        &self,
        p: &Provider,
        redirect_uri: &str,
        code: &Secret,
        verifier: &Secret,
    ) -> Result<Refreshed, Status>;
}

/// Token endpoint answer; only the tokens, their lifetime and the error code are read.
#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
    error: Option<String>,
}

impl TokenResponse {
    /// The tokens; `None` without a valid access token. An invalid refresh token is dropped.
    fn into_tokens(self) -> Option<Refreshed> {
        let access_token = Secret(self.access_token.filter(|t| is_key(t))?);
        Some(Refreshed {
            access_token,
            refresh_token: self.refresh_token.filter(|t| is_key(t)).map(Secret),
            expires_in: self.expires_in.map(Duration::from_secs),
        })
    }
}

/// [`TokenExchange`] over HTTP, without following redirects.
#[derive(Debug)]
pub struct HttpTokenExchange {
    client: reqwest::Client,
}

impl HttpTokenExchange {
    /// Builds the HTTP client.
    pub fn new() -> Result<Self, reqwest::Error> {
        let client = service_kit::http_client::builder()
            .timeout(TOKEN_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self { client })
    }

    /// POSTs `form` to the token endpoint of `p`, asking for JSON.
    async fn post(
        &self,
        p: &Provider,
        form: &[(&str, &str)],
    ) -> Result<reqwest::Response, reqwest::Error> {
        let req = self.client.post(p.token_url.clone()).form(form);
        req.header(ACCEPT, JSON_MEDIA_TYPE).send().await
    }
}

fn refused() -> Status {
    Status::failed_precondition(TOKEN_REFUSED)
}

/// The tokens of a code exchange answer. Errors never carry the body.
async fn exchanged(resp: reqwest::Response) -> Result<Refreshed, Status> {
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        tracing::warn!(status, "token endpoint refused the code");
        return Err(refused());
    }
    let body: Option<TokenResponse> = resp.json().await.ok();
    body.and_then(TokenResponse::into_tokens)
        .ok_or_else(refused)
}

#[tonic::async_trait]
impl TokenExchange for HttpTokenExchange {
    async fn exchange(
        &self,
        p: &Provider,
        redirect_uri: &str,
        code: &Secret,
        verifier: &Secret,
    ) -> Result<Refreshed, Status> {
        let form = [
            ("grant_type", "authorization_code"),
            ("code", code.expose()),
            ("redirect_uri", redirect_uri),
            ("client_id", &p.client_id),
            ("client_secret", p.client_secret.expose()),
            ("code_verifier", verifier.expose()),
        ];
        let resp = self.post(p, &form).await.map_err(|e| {
            tracing::warn!(connect = e.is_connect(), "token endpoint request failed");
            Status::unavailable("token_endpoint_unavailable")
        })?;
        exchanged(resp).await
    }
}

/// True when the answer says the refresh token is dead: HTTP 400 `invalid_grant`, or HTTP 200
/// with error `invalid_grant` or `bad_refresh_token`.
fn is_refusal(status: StatusCode, error: Option<&str>) -> bool {
    match status {
        StatusCode::BAD_REQUEST => error == Some(INVALID_GRANT),
        StatusCode::OK => matches!(error, Some(INVALID_GRANT | BAD_REFRESH_TOKEN)),
        _ => false,
    }
}

/// The tokens of a refresh answer. Only an [`is_refusal`] answer is [`RefreshError::Refused`];
/// every other failure is [`RefreshError::Unavailable`] and retried.
async fn refreshed(resp: reqwest::Response) -> Result<Refreshed, RefreshError> {
    let status = resp.status();
    let body: Option<TokenResponse> = resp.json().await.ok();
    if is_refusal(status, body.as_ref().and_then(|b| b.error.as_deref())) {
        return Err(RefreshError::Refused);
    }
    let body = body.filter(|_| status.is_success());
    body.and_then(TokenResponse::into_tokens).ok_or_else(|| {
        tracing::warn!(
            status = status.as_u16(),
            "token endpoint failed the refresh"
        );
        RefreshError::Unavailable
    })
}

/// [`TokenRefresher`] over HTTP for the configured providers.
#[derive(Debug)]
pub struct HttpTokenRefresher {
    http: HttpTokenExchange,
    providers: HashMap<String, Provider>,
}

impl HttpTokenRefresher {
    /// Builds the HTTP client; refreshes go to the token endpoints of `providers`.
    pub fn new(providers: HashMap<String, Provider>) -> Result<Self, reqwest::Error> {
        let http = HttpTokenExchange::new()?;
        Ok(Self { http, providers })
    }
}

#[tonic::async_trait]
impl TokenRefresher for HttpTokenRefresher {
    /// An unconfigured listed connector is `Unavailable`: retried once it is configured.
    async fn refresh(&self, listed_id: &str, token: &Secret) -> Result<Refreshed, RefreshError> {
        let Some(p) = self.providers.get(listed_id) else {
            tracing::warn!(%listed_id, "listed connector not configured; refresh deferred");
            return Err(RefreshError::Unavailable);
        };
        let form = [
            ("grant_type", "refresh_token"),
            ("refresh_token", token.expose()),
            ("client_id", &p.client_id),
            ("client_secret", p.client_secret.expose()),
        ];
        let resp = self.http.post(p, &form).await.map_err(|e| {
            tracing::warn!(connect = e.is_connect(), "token endpoint request failed");
            RefreshError::Unavailable
        })?;
        refreshed(resp).await
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use axum::http::{HeaderMap, StatusCode};
    use axum::Router;
    use reqwest::Url;
    use tokio::net::TcpListener;

    use super::*;
    use crate::provider::tests::registry_env;
    use crate::provider::FlowConfig;

    /// One token request seen by the fake endpoint: `Accept` header and form body.
    type Seen = Arc<Mutex<Vec<(String, String)>>>;

    async fn fake_token_endpoint(status: StatusCode, body: &'static str) -> (Provider, Seen) {
        let seen: Seen = Arc::default();
        let log = seen.clone();
        let app = Router::new().fallback(move |headers: HeaderMap, form: String| {
            let accept = headers[reqwest::header::ACCEPT]
                .to_str()
                .unwrap()
                .to_owned();
            log.lock().unwrap().push((accept, form));
            async move { (status, body) }
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        let config = FlowConfig::from_env(&registry_env).unwrap().unwrap();
        let mut gh = config.providers["github"].clone();
        gh.token_url = Url::parse(&format!("http://{addr}/token")).unwrap();
        (gh, seen)
    }

    #[tokio::test]
    async fn exchange_posts_the_code_with_its_verifier_and_reads_the_token() {
        let (gh, seen) = fake_token_endpoint(StatusCode::OK, r#"{"access_token":"gho_tok"}"#).await;
        let ex = HttpTokenExchange::new().unwrap();
        let (code, verifier) = (Secret("the-code".into()), Secret("the-verifier".into()));
        let token = ex
            .exchange(&gh, "https://r.test/cb", &code, &verifier)
            .await;
        assert_eq!(token.unwrap().access_token, Secret("gho_tok".into()));
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].0, JSON_MEDIA_TYPE);
        let want = "grant_type=authorization_code&code=the-code&redirect_uri=https%3A%2F%2Fr.test%2Fcb\
            &client_id=gh-client&client_secret=client-secret-do-not-leak&code_verifier=the-verifier";
        assert_eq!(seen[0].1, want);
    }

    #[tokio::test]
    async fn exchange_errors_are_refusals_without_the_body() {
        let leak = r#"{"error":"bad_verification_code","access_token":""}"#;
        for (status, body) in [(StatusCode::OK, leak), (StatusCode::BAD_REQUEST, leak)] {
            let (gh, _seen) = fake_token_endpoint(status, body).await;
            let ex = HttpTokenExchange::new().unwrap();
            let s = Secret(String::new());
            let err = ex
                .exchange(&gh, "https://r.test/cb", &s, &s)
                .await
                .unwrap_err();
            assert_eq!(err.code(), tonic::Code::FailedPrecondition);
            assert!(!format!("{err:?}").contains("bad_verification_code"));
        }
    }

    async fn refresh_at(
        status: StatusCode,
        body: &'static str,
    ) -> (Result<Refreshed, RefreshError>, Seen) {
        let (gh, seen) = fake_token_endpoint(status, body).await;
        let refresher = HttpTokenRefresher::new([("github".to_owned(), gh)].into()).unwrap();
        let got = refresher.refresh("github", &Secret("rt-old".into())).await;
        (got, seen)
    }

    #[tokio::test]
    async fn refresh_posts_the_refresh_grant_and_reads_the_rotated_tokens() {
        let body = r#"{"access_token":"at-new","refresh_token":"rt-new","expires_in":3600}"#;
        let (got, seen) = refresh_at(StatusCode::OK, body).await;
        let got = got.unwrap();
        assert_eq!(got.access_token, Secret("at-new".into()));
        assert_eq!(got.refresh_token, Some(Secret("rt-new".into())));
        assert_eq!(got.expires_in, Some(Duration::from_secs(3600)));
        let want = "grant_type=refresh_token&refresh_token=rt-old\
            &client_id=gh-client&client_secret=client-secret-do-not-leak";
        assert_eq!(seen.lock().unwrap()[0].1, want);
        let (got, _) = refresh_at(StatusCode::OK, r#"{"access_token":"at-new"}"#).await;
        let got = got.unwrap();
        assert_eq!((got.refresh_token, got.expires_in), (None, None));
    }

    #[tokio::test]
    async fn invalid_grant_and_an_http_200_bad_refresh_token_are_refusals() {
        let (grant, bad) = (
            r#"{"error":"invalid_grant"}"#,
            r#"{"error":"bad_refresh_token"}"#,
        );
        for (status, body) in [
            (StatusCode::BAD_REQUEST, grant),
            (StatusCode::OK, grant),
            (StatusCode::OK, bad),
        ] {
            let (got, _) = refresh_at(status, body).await;
            assert_eq!(got.unwrap_err(), RefreshError::Refused, "{status} {body}");
        }
    }

    #[tokio::test]
    async fn network_errors_5xx_and_other_answers_are_retried() {
        let other = r#"{"error":"invalid_client"}"#;
        for (status, body) in [
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                r#"{"error":"invalid_grant"}"#,
            ),
            (StatusCode::SERVICE_UNAVAILABLE, "{}"),
            (StatusCode::UNAUTHORIZED, r#"{"error":"invalid_grant"}"#),
            (StatusCode::BAD_REQUEST, other),
            (StatusCode::BAD_REQUEST, r#"{"error":"bad_refresh_token"}"#),
            (StatusCode::OK, other),
            (StatusCode::OK, "{}"),
        ] {
            let (got, _) = refresh_at(status, body).await;
            assert_eq!(
                got.unwrap_err(),
                RefreshError::Unavailable,
                "{status} {body}"
            );
        }
    }

    #[tokio::test]
    async fn an_unreachable_or_unconfigured_token_endpoint_is_retried() {
        let (mut gh, _) = fake_token_endpoint(StatusCode::OK, "{}").await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed = listener.local_addr().unwrap();
        drop(listener);
        gh.token_url = Url::parse(&format!("http://{closed}/token")).unwrap();
        let down = HttpTokenRefresher::new([("github".to_owned(), gh)].into()).unwrap();
        let got = down.refresh("github", &Secret("rt".into())).await;
        assert_eq!(got.unwrap_err(), RefreshError::Unavailable);
        let none = HttpTokenRefresher::new(HashMap::new()).unwrap();
        let got = none.refresh("github", &Secret("rt".into())).await;
        assert_eq!(got.unwrap_err(), RefreshError::Unavailable);
    }
}
