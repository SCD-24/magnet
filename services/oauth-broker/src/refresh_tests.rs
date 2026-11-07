use std::sync::Mutex;

use super::*;
use crate::provider::tests::registry_env;
use crate::provider::FlowConfig;
use crate::vault::tests::{key, Hook, Kv, MemVault};
use crate::vault::ApiKeyRecord;

const REFRESH_TOKEN: &str = "refresh-token-do-not-leak";
const NEW_ACCESS: &str = "access-token-do-not-leak";
const LIFETIME: Duration = Duration::from_hours(1);
const FAR: Duration = Duration::from_mins(30);
const NEAR: Duration = Duration::from_mins(4);
const EPOCH_OFFSET: Duration = Duration::from_hours(24 * 365);
/// Calls of a pass on a [`MemVault`]: 0 lists; then the refresh writes in order.
const DURING_REFRESH: usize = 1;
const BEFORE_CRED_WRITE: usize = 2;
const BEFORE_LAST_WRITE: usize = 3;

type Calls<T> = Arc<Mutex<Vec<T>>>;

/// Answers every refresh with `answer`; records the (listed id, refresh token) it saw.
struct FakeTokens {
    answer: Result<Refreshed, RefreshError>,
    seen: Calls<(String, String)>,
}

#[tonic::async_trait]
impl TokenRefresher for FakeTokens {
    async fn refresh(&self, id: &str, token: &Secret) -> Result<Refreshed, RefreshError> {
        self.seen
            .lock()
            .unwrap()
            .push((id.into(), token.expose().into()));
        self.answer.clone()
    }
}

/// Records (user, connection, status); fails when `fail` is set.
#[derive(Default)]
pub(crate) struct FakeRegistry {
    pub(crate) calls: Calls<(String, String, String)>,
    pub(crate) fail: bool,
}

#[tonic::async_trait]
impl RegistryStatus for FakeRegistry {
    async fn set_status(&self, user: &str, conn: &str, status: &str) -> Result<(), Status> {
        let call = (user.into(), conn.into(), status.into());
        self.calls.lock().unwrap().push(call);
        if self.fail {
            return Err(Status::unavailable("registry down"));
        }
        Ok(())
    }
}

/// Lists `tracked`; records (connection id, expiry) of every save and the id of every forget.
#[derive(Default)]
struct FakeSource {
    tracked: Vec<Tracked>,
    saved: Calls<(String, Option<SystemTime>)>,
    forgot: Calls<String>,
}

#[tonic::async_trait]
impl RefreshSource for FakeSource {
    async fn list(&self) -> Result<Vec<Tracked>, Status> {
        Ok(self.tracked.clone())
    }

    async fn save(
        &self,
        t: &Tracked,
        _: &Refreshed,
        at: Option<SystemTime>,
    ) -> Result<Saved, Status> {
        self.saved
            .lock()
            .unwrap()
            .push((t.connection_id.clone(), at));
        Ok(Saved::Stored)
    }

    async fn forget(&self, t: &Tracked) -> Result<(), Status> {
        self.forgot.lock().unwrap().push(t.connection_id.clone());
        Ok(())
    }
}

struct Harness {
    refresher: Refresher,
    source: Arc<FakeSource>,
    tokens: Arc<FakeTokens>,
    registry: Arc<FakeRegistry>,
}

fn tracked(conn: &str, expires_at: Option<SystemTime>) -> Tracked {
    Tracked {
        user_id: "u1".into(),
        connection_id: conn.into(),
        listed_id: "github".into(),
        refresh_token: Secret(REFRESH_TOKEN.into()),
        expires_at,
        version: 1,
    }
}

fn answer() -> Refreshed {
    Refreshed {
        access_token: Secret(NEW_ACCESS.into()),
        refresh_token: None,
        expires_in: Some(LIFETIME),
    }
}

/// One connection per entry of `expiries`, named c0, c1, ...; each expires that long after
/// `now` (`None`: no expiry).
fn tracked_at(now: SystemTime, expiries: &[Option<Duration>]) -> Vec<Tracked> {
    let list = expiries.iter().enumerate();
    list.map(|(i, d)| tracked(&format!("c{i}"), d.map(|d| now + d)))
        .collect()
}

type Answer = Result<Refreshed, RefreshError>;

/// The injected wall-clock time.
fn now() -> SystemTime {
    SystemTime::UNIX_EPOCH + EPOCH_OFFSET
}

/// `expiries` as in [`tracked_at`], from [`now`].
fn harness(expiries: &[Option<Duration>], answer: Answer, fail: bool) -> Harness {
    let source = Arc::new(FakeSource {
        tracked: tracked_at(now(), expiries),
        ..FakeSource::default()
    });
    let tokens = Arc::new(FakeTokens {
        answer,
        seen: Calls::default(),
    });
    let registry = Arc::new(FakeRegistry {
        fail,
        ..FakeRegistry::default()
    });
    let clock: WallClock = Arc::new(now);
    let refresher = Refresher::new(source.clone(), tokens.clone(), registry.clone(), clock);
    Harness {
        refresher,
        source,
        tokens,
        registry,
    }
}

#[tokio::test]
async fn refreshes_only_tokens_expiring_within_the_leeway() {
    let h = harness(
        &[Some(FAR), Some(NEAR), Some(Duration::ZERO)],
        Ok(answer()),
        false,
    );
    let report = h.refresher.run_pass().await;
    assert_eq!(report.refreshed, 2);
    let want = ("github".to_owned(), REFRESH_TOKEN.to_owned());
    assert_eq!(*h.tokens.seen.lock().unwrap(), vec![want.clone(), want]);
    let want = vec![
        ("c1".to_owned(), Some(now() + LIFETIME)),
        ("c2".to_owned(), Some(now() + LIFETIME)),
    ];
    assert_eq!(*h.source.saved.lock().unwrap(), want);
    assert!(h.registry.calls.lock().unwrap().is_empty());
}

#[test]
fn a_token_past_its_expiry_is_due() {
    let now = SystemTime::UNIX_EPOCH + EPOCH_OFFSET;
    assert!(is_due(&tracked("c0", Some(SystemTime::UNIX_EPOCH)), now));
    assert!(!is_due(&tracked("c0", Some(now + FAR)), now));
}

#[tokio::test]
async fn a_refused_refresh_marks_the_connection_needs_reconnect_and_forgets_it() {
    let h = harness(&[Some(FAR), Some(NEAR)], Err(RefreshError::Refused), false);
    let report = h.refresher.run_pass().await;
    let want = PassReport {
        marked_needs_reconnect: 1,
        ..PassReport::default()
    };
    assert_eq!(report, want);
    let call = (
        "u1".to_owned(),
        "c1".to_owned(),
        "needs_reconnect".to_owned(),
    );
    assert_eq!(*h.registry.calls.lock().unwrap(), vec![call]);
    assert!(h.source.saved.lock().unwrap().is_empty());
    assert_eq!(*h.source.forgot.lock().unwrap(), vec!["c1".to_owned()]);
}

#[tokio::test]
async fn an_unavailable_token_endpoint_is_retried_not_marked() {
    let h = harness(&[Some(NEAR)], Err(RefreshError::Unavailable), false);
    let report = h.refresher.run_pass().await;
    assert_eq!(report.deferred, 1);
    assert!(h.registry.calls.lock().unwrap().is_empty());
    assert!(h.source.forgot.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_registry_failure_is_counted_and_the_pass_continues() {
    let h = harness(&[Some(NEAR), Some(NEAR)], Err(RefreshError::Refused), true);
    let report = h.refresher.run_pass().await;
    assert_eq!(report.failed, 2);
    assert_eq!(h.registry.calls.lock().unwrap().len(), 2);
    assert!(h.source.forgot.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_token_without_expiry_is_never_refreshed_and_a_refresh_without_one_keeps_none() {
    let h = harness(&[None], Ok(answer()), false);
    assert_eq!(h.refresher.run_pass().await, PassReport::default());
    assert!(h.tokens.seen.lock().unwrap().is_empty());
    let no_expiry = Refreshed {
        expires_in: None,
        ..answer()
    };
    let h = harness(&[Some(NEAR)], Ok(no_expiry), false);
    assert_eq!(h.refresher.run_pass().await.refreshed, 1);
    assert_eq!(
        *h.source.saved.lock().unwrap(),
        vec![("c0".to_owned(), None)]
    );
}

fn providers() -> HashMap<String, Provider> {
    let config = FlowConfig::from_env(&registry_env).unwrap().unwrap();
    config.providers
}

fn bearer(token: &str) -> ApiKeyRecord {
    bearer_record(&Secret(token.into()), "api.githubcopilot.com")
}

/// One pass over a [`MemVault`] holding connection c1 of u1, due now; `hook` as in [`MemVault`].
async fn pass_on_vault(
    answer: Refreshed,
    hook: Option<(usize, Hook)>,
) -> (PassReport, Arc<MemVault>) {
    let vault = Arc::<MemVault>::default();
    let record = RefreshRecord::new("github".into(), Secret(REFRESH_TOKEN.into()), Some(now()));
    vault.kv.lock().unwrap().put_refresh("u1", "c1", record);
    *vault.hook.lock().unwrap() = hook;
    let source = Arc::new(VaultSource::new(vault.clone(), vault.clone(), &providers()));
    let tokens = Arc::new(FakeTokens {
        answer: Ok(answer),
        seen: Calls::default(),
    });
    let clock: WallClock = Arc::new(now);
    let refresher = Refresher::new(source, tokens, Arc::<FakeRegistry>::default(), clock);
    (refresher.run_pass().await, vault)
}

#[tokio::test]
async fn a_refresh_rewrites_the_pinned_credential_and_stores_a_rotated_token_first() {
    let first: Arc<Mutex<Option<RefreshRecord>>> = Arc::default();
    let seen = first.clone();
    let peek: Hook = Box::new(move |kv| {
        *seen.lock().unwrap() = kv.refresh.get(&key("u1", "c1")).map(|e| e.0.clone());
    });
    let rotated = Refreshed {
        refresh_token: Some(Secret("rotated".into())),
        ..answer()
    };
    let (report, vault) = pass_on_vault(rotated, Some((BEFORE_CRED_WRITE, peek))).await;
    assert_eq!(report.refreshed, 1);
    let kv = vault.kv.lock().unwrap();
    assert_eq!(kv.creds[&key("u1", "c1")], bearer(NEW_ACCESS));
    let record = |at| RefreshRecord::new("github".into(), Secret("rotated".into()), at);
    let want = (record(Some(now() + LIFETIME)), 3);
    assert_eq!(kv.refresh[&key("u1", "c1")], want);
    assert_eq!(*first.lock().unwrap(), Some(record(Some(now()))));
}

#[tokio::test]
async fn a_revoke_during_a_refresh_leaves_no_credential_and_no_refresh_state() {
    for at in [DURING_REFRESH, BEFORE_CRED_WRITE, BEFORE_LAST_WRITE] {
        let revoke: Hook = Box::new(|kv| kv.revoke("u1", "c1"));
        let (report, vault) = pass_on_vault(answer(), Some((at, revoke))).await;
        assert_eq!(report.discarded, 1, "{at}");
        let kv = vault.kv.lock().unwrap();
        assert!(kv.creds.is_empty() && kv.refresh.is_empty(), "{at}");
    }
}

/// `CompleteAuthorization` of a new grant: credential first, then refresh state.
fn reconnect(kv: &mut Kv) {
    kv.creds
        .insert(key("u1", "c1"), bearer("reconnected-access"));
    let record = RefreshRecord::new("github".into(), Secret("reconnected".into()), None);
    kv.put_refresh("u1", "c1", record);
}

#[tokio::test]
async fn a_reconnect_during_a_refresh_keeps_the_newer_token() {
    for at in [DURING_REFRESH, BEFORE_LAST_WRITE] {
        let (report, vault) = pass_on_vault(answer(), Some((at, Box::new(reconnect)))).await;
        assert_eq!(report.discarded, 1, "{at}");
        let kv = vault.kv.lock().unwrap();
        assert_eq!(
            kv.creds[&key("u1", "c1")],
            bearer("reconnected-access"),
            "{at}"
        );
        let token = &kv.refresh[&key("u1", "c1")].0.refresh_token;
        assert_eq!(*token, Secret("reconnected".into()), "{at}");
    }
}

#[tokio::test]
async fn the_vault_source_lists_records_per_user_and_forgets_by_deleting() {
    let vault = Arc::<MemVault>::default();
    let record = RefreshRecord::new("github".into(), Secret(REFRESH_TOKEN.into()), None);
    {
        let mut kv = vault.kv.lock().unwrap();
        kv.put_refresh("u1", "c1", record.clone());
        kv.put_refresh("u2", "c1", record);
    }
    let source = VaultSource::new(vault.clone(), vault.clone(), &providers());
    let listed = source.list().await.unwrap();
    let users: Vec<&str> = listed.iter().map(|t| t.user_id.as_str()).collect();
    assert_eq!(users, ["u1", "u2"]);
    let fresh = |t: &Tracked| t.expires_at.is_none() && t.version == 1;
    assert!(listed.iter().all(fresh));
    source.forget(&listed[1]).await.unwrap();
    let left: Vec<_> = vault.kv.lock().unwrap().refresh.keys().cloned().collect();
    assert_eq!(left, [key("u1", "c1")]);
    let unknown = Tracked {
        listed_id: "gitlab".into(),
        ..listed[0].clone()
    };
    assert!(source.save(&unknown, &answer(), None).await.is_err());
    assert!(vault.kv.lock().unwrap().creds.is_empty());
}
