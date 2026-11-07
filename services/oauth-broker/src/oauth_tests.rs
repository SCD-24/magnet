use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use reqwest::Url;
use tonic::Code;

use super::*;
use crate::grpc::tests::{capture_logs, captured, Call, FakeVault};
use crate::refresh::tests::FakeRegistry;
use crate::state::Clock;
use crate::vault::tests::{FakeRefreshStore, RefreshCall};

const UID: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CODE: &str = "code-do-not-leak";
const TOKEN: &str = "gho_token-do-not-leak";
const CLIENT_SECRET: &str = "client-secret-do-not-leak";

/// Records the code and verifier of every exchange; answers `TOKEN` plus `grant`.
#[derive(Default)]
struct FakeExchange {
    seen: Mutex<Vec<(String, String)>>,
    /// Refresh token and lifetime answered with the access token.
    grant: Mutex<(Option<&'static str>, Option<Duration>)>,
}

#[tonic::async_trait]
impl TokenExchange for FakeExchange {
    async fn exchange(
        &self,
        _: &Provider,
        _: &str,
        code: &Secret,
        verifier: &Secret,
    ) -> Result<Refreshed, Status> {
        let seen = (code.expose().into(), verifier.expose().into());
        self.seen.lock().unwrap().push(seen);
        let (refresh, expires_in) = *self.grant.lock().unwrap();
        Ok(Refreshed {
            access_token: Secret(TOKEN.into()),
            refresh_token: refresh.map(|t| Secret(t.into())),
            expires_in,
        })
    }
}

/// Records (user, connection, enabled, vault writes so far) of each call; enables write unless `fail`.
struct FakeFlag {
    vault: Arc<FakeVault>,
    calls: Mutex<Vec<(String, String, bool, usize)>>,
    enabled: Mutex<bool>,
    fail: bool,
}

#[tonic::async_trait]
impl WriteFlag for FakeFlag {
    async fn set_write_enabled(&self, user: &str, conn: &str, on: bool) -> Result<(), Status> {
        let stored = self.vault.calls.lock().unwrap().len();
        let call = (user.into(), conn.into(), on, stored);
        self.calls.lock().unwrap().push(call);
        *self.enabled.lock().unwrap() = on && !self.fail;
        let down = || Status::unavailable("registry down");
        (!self.fail).then_some(()).ok_or_else(down)
    }
}

fn github() -> Provider {
    let url = |s: &str| Url::parse(s).unwrap();
    Provider {
        authorize_url: url("https://github.com/login/oauth/authorize"),
        token_url: url("https://github.com/login/oauth/access_token"),
        read_scopes: vec!["read:user".into(), "repo".into()],
        write_scopes: vec!["repo".into(), "workflow".into()],
        host: "api.githubcopilot.com".into(),
        client_id: "gh-client".into(),
        client_secret: Secret(CLIENT_SECRET.into()),
    }
}

struct Harness {
    flow: Flow,
    vault: Arc<FakeVault>,
    refresh: Arc<FakeRefreshStore>,
    registry: Arc<FakeRegistry>,
    flag: Arc<FakeFlag>,
    exchange: Arc<FakeExchange>,
    now: Arc<Mutex<Instant>>,
}

/// Wall-clock time of every harness.
const WALL: Duration = Duration::from_secs(1_700_000_000);

fn config() -> FlowConfig {
    let providers = HashMap::from([("github".to_owned(), github())]);
    let redirect_uri = "https://app.example.test/cb".into();
    FlowConfig {
        providers,
        redirect_uri,
    }
}

fn harness_with(registry: FakeRegistry) -> Harness {
    harness_flag(registry, false)
}

fn harness_flag(registry: FakeRegistry, fail_flag: bool) -> Harness {
    let now = Arc::new(Mutex::new(Instant::now()));
    let read = now.clone();
    let clock: Clock = Arc::new(move || *read.lock().unwrap());
    let (vault, exchange) = (Arc::<FakeVault>::default(), Arc::<FakeExchange>::default());
    let (refresh, registry) = (Arc::<FakeRefreshStore>::default(), Arc::new(registry));
    let flag = Arc::new(FakeFlag {
        vault: vault.clone(),
        calls: Mutex::default(),
        enabled: Mutex::default(),
        fail: fail_flag,
    });
    let backends = Backends {
        exchange: exchange.clone(),
        creds: vault.clone(),
        refresh: refresh.clone(),
        registry: registry.clone(),
        write_flag: flag.clone(),
    };
    let wall: WallClock = Arc::new(|| SystemTime::UNIX_EPOCH + WALL);
    let flow = Flow::new(config(), backends, clock, wall);
    Harness {
        flow,
        vault,
        refresh,
        registry,
        flag,
        exchange,
        now,
    }
}

fn harness() -> Harness {
    harness_with(FakeRegistry::default())
}

fn start_req(
    listed_id: &str,
    connection_id: &str,
    write: bool,
) -> OAuthFlowStartAuthorizationRequest {
    let (user_id, connection_id) = (UID.into(), connection_id.into());
    OAuthFlowStartAuthorizationRequest {
        user_id,
        connection_id,
        listed_id: listed_id.into(),
        write,
    }
}

fn complete_req(user_id: &str, state: &str, code: &str) -> OAuthFlowCompleteAuthorizationRequest {
    let (user_id, state, code) = (user_id.into(), state.into(), code.into());
    OAuthFlowCompleteAuthorizationRequest {
        user_id,
        state,
        code,
    }
}

impl Harness {
    /// Starts an authorization of connection `c1`; returns the authorize URL's query.
    fn start(&self, write: bool) -> HashMap<String, String> {
        let url = self.flow.start(start_req("github", "c1", write)).unwrap();
        let url = Url::parse(&url).unwrap();
        assert_eq!(url.path(), "/login/oauth/authorize");
        url.query_pairs().into_owned().collect()
    }

    async fn finish(&self, write: bool) {
        let req = complete_req(UID, &self.start(write)["state"], CODE);
        let done = self.flow.complete(req).await.unwrap();
        let got = (&*done.connection_id, &*done.listed_id, done.write);
        assert_eq!(got, ("c1", "github", write));
    }

    async fn complete(&self, user_id: &str, state: &str) -> Code {
        let done = self.flow.complete(complete_req(user_id, state, CODE)).await;
        done.err().map_or(Code::Ok, |e| e.code())
    }
}

#[test]
fn s256_matches_rfc7636_appendix_b() {
    let challenge = s256_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
    assert_eq!(challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
}

#[test]
fn authorize_url_asks_read_scopes_unless_write_is_set() {
    let h = harness();
    let q = h.start(false);
    assert_eq!(q["scope"], "read:user repo");
    assert_eq!(q["response_type"], "code");
    assert_eq!(q["client_id"], "gh-client");
    assert_eq!(q["redirect_uri"], "https://app.example.test/cb");
    assert_eq!(q["code_challenge_method"], "S256");
    assert_eq!(q["state"].len(), 43);
    assert_eq!(h.start(true)["scope"], "read:user repo workflow");
    assert_ne!(h.start(false)["state"], q["state"]);
}

#[tokio::test]
async fn completion_stores_the_bearer_token_for_the_connection_pinned_to_the_host() {
    let h = harness();
    let q = h.start(false);
    assert_eq!(h.complete(UID, &q["state"]).await, Code::Ok);
    let (code, verifier) = h.exchange.seen.lock().unwrap()[0].clone();
    assert_eq!(code, CODE);
    assert_eq!(s256_challenge(&verifier), q["code_challenge"]);
    assert!(!q.values().any(|v| *v == verifier));
    let record = bearer_record(&Secret(TOKEN.into()), "api.githubcopilot.com");
    assert_eq!(record.value, format!("Bearer {TOKEN}"));
    let want = vec![Call::Put(UID.into(), "c1".into(), record)];
    assert_eq!(*h.vault.calls.lock().unwrap(), want);
}

#[tokio::test]
async fn write_completion_enables_write_once_after_the_token_is_stored() {
    let h = harness();
    h.finish(true).await;
    let want = vec![(UID.to_owned(), "c1".to_owned(), true, 1)];
    assert_eq!(*h.flag.calls.lock().unwrap(), want);
}

#[tokio::test]
async fn read_completion_never_touches_the_write_flag() {
    let h = harness();
    h.finish(false).await;
    assert!(h.flag.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_registry_failure_fails_completion_and_leaves_write_disabled() {
    let h = harness_flag(FakeRegistry::default(), true);
    let req = complete_req(UID, &h.start(true)["state"], CODE);
    let err = h.flow.complete(req).await;
    assert_eq!(err.unwrap_err().code(), Code::Unavailable);
    assert_eq!(h.flag.calls.lock().unwrap().len(), 1);
    assert!(!*h.flag.enabled.lock().unwrap());
}

#[tokio::test]
async fn a_state_is_refused_when_replayed_foreign_or_unknown() {
    let h = harness();
    let state = h.start(false)["state"].clone();
    assert_eq!(h.complete(UID, &state).await, Code::Ok);
    assert_eq!(h.complete(UID, &state).await, Code::FailedPrecondition);
    let state = h.start(false)["state"].clone();
    let other = "01BX5ZZKBKACTAV9WEVGEMMVRZ";
    assert_eq!(h.complete(other, &state).await, Code::FailedPrecondition);
    assert_eq!(h.complete(UID, &state).await, Code::FailedPrecondition);
    assert_eq!(
        h.complete(UID, "never-issued").await,
        Code::FailedPrecondition
    );
    assert_eq!(h.vault.calls.lock().unwrap().len(), 1);
    assert_eq!(h.exchange.seen.lock().unwrap().len(), 1);
    assert!(h.flag.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_state_expires_ten_minutes_after_issue() {
    let h = harness();
    let (early, late) = (
        h.start(false)["state"].clone(),
        h.start(false)["state"].clone(),
    );
    *h.now.lock().unwrap() += Duration::from_secs(599);
    assert_eq!(h.complete(UID, &early).await, Code::Ok);
    *h.now.lock().unwrap() += Duration::from_secs(1);
    assert_eq!(h.complete(UID, &late).await, Code::FailedPrecondition);
}

#[tokio::test]
async fn invalid_input_is_refused_without_consuming_the_state() {
    let h = harness();
    let refused = |r| h.flow.start(r).unwrap_err().code();
    assert_eq!(
        refused(start_req("gitlab", "c1", false)),
        Code::FailedPrecondition
    );
    assert_eq!(
        refused(start_req("github", "../c1", false)),
        Code::InvalidArgument
    );
    let state = h.start(false)["state"].clone();
    assert_eq!(h.complete("u/1", &state).await, Code::InvalidArgument);
    let err = h.flow.complete(complete_req(UID, &state, "a\r\nb")).await;
    assert_eq!(err.unwrap_err().code(), Code::InvalidArgument);
    assert!(h.vault.calls.lock().unwrap().is_empty());
    assert_eq!(h.complete(UID, &state).await, Code::Ok);
}

#[tokio::test]
async fn rpcs_without_a_peer_certificate_touch_nothing() {
    let h = harness();
    let start = h
        .flow
        .start_authorization(Request::new(start_req("github", "c1", false)));
    assert_eq!(start.await.unwrap_err().code(), Code::Unauthenticated);
    let complete = Request::new(complete_req(UID, "s", CODE));
    let complete = h.flow.complete_authorization(complete).await;
    assert_eq!(complete.unwrap_err().code(), Code::Unauthenticated);
    let revoke = Request::new(OAuthFlowRevokeRequest::default());
    assert_eq!(
        h.flow.revoke(revoke).await.unwrap_err().code(),
        Code::Unauthenticated
    );
    assert!(h.flow.states.lock().is_empty());
    assert!(h.vault.calls.lock().unwrap().is_empty());
    assert!(h.refresh.calls.lock().unwrap().is_empty());
    assert!(h.registry.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn logs_errors_and_debug_output_never_contain_secrets() {
    capture_logs();
    let h = harness();
    let state = h.start(true)["state"].clone();
    assert_eq!(h.complete(UID, &state).await, Code::Ok);
    let replay = h.flow.complete(complete_req(UID, &state, CODE)).await;
    let verifier = h.exchange.seen.lock().unwrap()[0].1.clone();
    let out = format!("{} {:?} {replay:?}", captured(), h.flow);
    assert!(out.contains("oauth access token stored"), "{out}");
    for secret in [CODE, TOKEN, CLIENT_SECRET, &verifier] {
        assert!(!out.contains(secret), "{out}");
    }
}

#[tokio::test]
async fn completion_keeps_the_refresh_token_with_its_expiry_or_drops_an_old_one() {
    let h = harness();
    *h.exchange.grant.lock().unwrap() = (Some("rt-1"), Some(Duration::from_secs(3600)));
    assert_eq!(h.complete(UID, &h.start(false)["state"]).await, Code::Ok);
    *h.exchange.grant.lock().unwrap() = (Some("rt-2"), None);
    assert_eq!(h.complete(UID, &h.start(false)["state"]).await, Code::Ok);
    *h.exchange.grant.lock().unwrap() = (None, Some(Duration::from_secs(3600)));
    assert_eq!(h.complete(UID, &h.start(false)["state"]).await, Code::Ok);
    let record = |token: &str, at| RefreshRecord::new("github".into(), Secret(token.into()), at);
    let at = SystemTime::UNIX_EPOCH + WALL + Duration::from_secs(3600);
    let want = vec![
        RefreshCall::Put(UID.into(), "c1".into(), record("rt-1", Some(at))),
        RefreshCall::Put(UID.into(), "c1".into(), record("rt-2", None)),
        RefreshCall::Delete(UID.into(), "c1".into()),
    ];
    assert_eq!(*h.refresh.calls.lock().unwrap(), want);
}

fn revoke_req(user_id: &str, connection_id: &str) -> OAuthFlowRevokeRequest {
    let (user_id, connection_id) = (user_id.into(), connection_id.into());
    OAuthFlowRevokeRequest {
        user_id,
        connection_id,
    }
}

#[tokio::test]
async fn revoke_removes_both_records_of_that_user_only_then_marks_revoked() {
    let h = harness();
    h.flow
        .revoke_connection(revoke_req(UID, "c1"))
        .await
        .unwrap();
    let want = vec![Call::Delete(UID.into(), "c1".into())];
    assert_eq!(*h.vault.calls.lock().unwrap(), want);
    let want = vec![RefreshCall::Delete(UID.into(), "c1".into())];
    assert_eq!(*h.refresh.calls.lock().unwrap(), want);
    let want = (UID.to_owned(), "c1".to_owned(), "revoked".to_owned());
    assert_eq!(*h.registry.calls.lock().unwrap(), vec![want]);
    for (uid, conn) in [("../u", "c1"), (UID, "a.b"), ("", "c1")] {
        let err = h.flow.revoke_connection(revoke_req(uid, conn)).await;
        assert_eq!(err.unwrap_err().code(), Code::InvalidArgument);
    }
    assert_eq!(h.vault.calls.lock().unwrap().len(), 1);
    assert_eq!(h.registry.calls.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_registry_failure_after_revoke_deleted_the_tokens_is_returned_and_retriable() {
    let failing = FakeRegistry {
        fail: true,
        ..FakeRegistry::default()
    };
    let h = harness_with(failing);
    let err = h.flow.revoke_connection(revoke_req(UID, "c1")).await;
    let err = err.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(err.message(), "connection_status_not_set");
    assert_eq!(h.vault.calls.lock().unwrap().len(), 1);
    assert_eq!(h.refresh.calls.lock().unwrap().len(), 1);
    let retried = h.flow.revoke_connection(revoke_req(UID, "c1")).await;
    assert_eq!(retried.unwrap_err().code(), Code::Unavailable);
    assert_eq!(h.registry.calls.lock().unwrap().len(), 2);
}
