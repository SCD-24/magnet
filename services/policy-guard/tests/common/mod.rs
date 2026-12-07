//! Shared fakes and database seeding for the integration tests.
#![allow(dead_code)]

pub mod dev;
pub mod dev_settings;
pub mod gate;
pub mod paste;
pub mod room;
pub mod settings;
pub mod stub;
pub mod sub_agent;
pub mod switches;

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use exec_token::SigningKey;
use guard_proto::guard::v1::tool_risk_result::Result as RiskResult;
use guard_proto::guard::v1::{
    ActionKind, ActionRequest, AgentPrincipal, ExecuteRequest, GetAgentPrincipalRequest,
    GetToolRiskRequest, GetToolRisksRequest, GetToolRisksResponse, Grant, GrantMode, JudgeRequest,
    JudgeVerdict, ListGrantsRequest, ListGrantsResponse, LookupError, RiskClass, ToolRiskInfo,
    ToolRiskResult,
};
use policy_guard::api::Deps;
use policy_guard::clients::{
    ClientError, Executor, IntentJudge, Principals, ResolvedUser, ToolRisk, UserDirectory,
    WorkflowSignals,
};
use policy_guard::oidc::{Identity, OidcError, StepUp, TokenVerifier};
use policy_guard::store::Store;
use policy_guard::token::{Keyring, LoadedKey, SharedKeyring};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::PgPool;

/// Tool used by the default request.
pub const TOOL_REF: &str = "mail@1:send";
/// Tool ref of agent messages.
pub const MESSAGE_TOOL_REF: &str = "magnet.send_agent_message";
/// Destination of the default request; `FakeRisk` binds MCP tools to it.
pub const REQUEST_DESTINATION: &str = "https://api.example.com/v1/send";
/// Credential handle of the default request; `FakeRisk` binds MCP tools to it.
pub const REQUEST_CREDENTIAL: &str = "h1";
/// SHA-256 (hex) of the message text used by `message_request`.
pub const MESSAGE_TEXT_SHA256: &str =
    "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
/// Definition version pinned on seeded tasks.
pub const DEF_VERSION: i32 = 3;

/// The actions a fake grant lists: a grant without an action list covers none (#830), so the fakes
/// list every action the integration tests propose.
pub fn every_test_actions() -> Vec<String> {
    [
        "click",
        "create",
        "create_issue",
        "delete",
        "exec",
        "exec_root",
        "fetch",
        "glob",
        "grep",
        "install_packages",
        "list",
        "list_programs",
        "lookup",
        "map",
        "note",
        "post",
        "program_logs",
        "propose",
        "read",
        "record_review",
        "run_job",
        "screenshot",
        "search",
        "send",
        "show",
        "start_program",
        "stop_program",
        "task",
        "ui_tree",
        "update",
        "write",
    ]
    .map(String::from)
    .to_vec()
}

/// Fake Agent Registry.
pub struct FakePrincipals {
    pub grant_mode: Mutex<GrantMode>,
    pub outage: Mutex<bool>,
    /// Extra per-tool grants returned besides the `mail` grant.
    pub extra_grants: Mutex<Vec<(String, GrantMode)>>,
    pub list_grants_calls: AtomicUsize,
    /// Agent ids answered with `NotFound` (other users' or nonexistent agents).
    pub not_owned: Mutex<HashSet<String>>,
    /// Agent ids whose principal lookup fails with `Unavailable`.
    pub outage_for: Mutex<HashSet<String>>,
}

#[async_trait]
impl Principals for FakePrincipals {
    async fn get_agent_principal(
        &self,
        req: GetAgentPrincipalRequest,
    ) -> Result<AgentPrincipal, ClientError> {
        if *self.outage.lock().unwrap() {
            return Err(ClientError::Unavailable("down".into()));
        }
        if self.outage_for.lock().unwrap().contains(&req.agent_id) {
            return Err(ClientError::Unavailable("down for agent".into()));
        }
        if self.not_owned.lock().unwrap().contains(&req.agent_id) {
            return Err(ClientError::NotFound);
        }
        Ok(AgentPrincipal {
            agent_id: req.agent_id,
            user_id: req.user_id,
            status: "active".into(),
            active_definition_version: DEF_VERSION.to_string(),
            can_delegate_to: vec![],
            handle: String::new(),
        })
    }

    async fn list_grants(&self, _: ListGrantsRequest) -> Result<ListGrantsResponse, ClientError> {
        self.list_grants_calls.fetch_add(1, Ordering::SeqCst);
        let mode = *self.grant_mode.lock().unwrap();
        let mut grants = vec![("mail".to_string(), mode)];
        grants.extend(self.extra_grants.lock().unwrap().iter().cloned());
        Ok(ListGrantsResponse {
            grants: grants
                .into_iter()
                .map(|(tool_id, mode)| Grant {
                    tool_id,
                    mode: mode as i32,
                    limits_json: b"{}".to_vec(),
                    has_actions: true,
                    actions: every_test_actions(),
                })
                .collect(),
        })
    }
}

/// Principals whose grants are the real `policy."grant"` rows of the agent, shaped like the
/// Agent Registry's `ListGrants` (`tool_id`, `mode`, `limits` as JSON, `null` when absent).
pub struct DbPrincipals {
    pub pool: PgPool,
}

#[async_trait]
impl Principals for DbPrincipals {
    async fn get_agent_principal(
        &self,
        req: GetAgentPrincipalRequest,
    ) -> Result<AgentPrincipal, ClientError> {
        Ok(AgentPrincipal {
            agent_id: req.agent_id,
            user_id: req.user_id,
            status: "active".into(),
            active_definition_version: DEF_VERSION.to_string(),
            can_delegate_to: vec![],
            handle: String::new(),
        })
    }

    async fn list_grants(&self, req: ListGrantsRequest) -> Result<ListGrantsResponse, ClientError> {
        let down = |e: sqlx::Error| ClientError::Unavailable(e.to_string());
        let mut tx = self.pool.begin().await.map_err(down)?;
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(&req.user_id)
            .execute(&mut *tx)
            .await
            .map_err(down)?;
        let rows: Vec<(String, String, String, Option<Vec<String>>)> = sqlx::query_as(
            "SELECT tool_id::text, mode::text, COALESCE(limits::text, 'null'), actions \
             FROM policy.\"grant\" WHERE agent_id = $1::text AND user_id = $2::text \
             ORDER BY tool_id",
        )
        .bind(&req.agent_id)
        .bind(&req.user_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(down)?;
        tx.rollback().await.map_err(down)?;
        Ok(ListGrantsResponse {
            grants: rows
                .into_iter()
                .map(|(tool_id, mode, limits, actions)| Grant {
                    tool_id,
                    mode: match mode.as_str() {
                        "allow" => GrantMode::Allow,
                        "approve" => GrantMode::Approve,
                        _ => GrantMode::Deny,
                    } as i32,
                    limits_json: limits.into_bytes(),
                    // As the registry answers: the list and a presence flag, NULL = legacy.
                    has_actions: actions.is_some(),
                    actions: actions.unwrap_or_default(),
                })
                .collect(),
        })
    }
}

/// Fake tool registry; reports a read tool when `read` is set.
#[derive(Default)]
pub struct FakeRisk {
    pub read: AtomicBool,
    /// Report `write_irreversible` instead of `write_reversible`.
    pub irreversible: AtomicBool,
    /// Report `spend` instead of `write_reversible`.
    pub spend: AtomicBool,
    /// Refs answered with `NOT_FOUND`.
    pub unknown: Mutex<HashSet<String>>,
    /// Refs answered with `FAILED_PRECONDITION` `connection_needs_reconnect` by the batch lookup.
    pub needs_reconnect: Mutex<HashSet<String>>,
    /// Refs answered with `FAILED_PRECONDITION` `tool_paused` by the batch lookup.
    pub paused: Mutex<HashSet<String>>,
    pub outage: AtomicBool,
    /// Error answered by the single lookup instead of the tool's info.
    pub single_failure: Mutex<Option<ClientError>>,
    /// Allowed domains reported for `web_fetch` (which binds its destination to `url`).
    pub fetch_domains: Mutex<Vec<String>>,
    /// Report the catalogue's `internal:computer` domain for `computer` instead of the generic one.
    pub computer_internal: AtomicBool,
    /// Report MCP tools (`mcp_` refs) with an empty server-side `mcp_tool` name.
    pub mcp_unnamed: AtomicBool,
    pub single_calls: AtomicUsize,
    pub batch_calls: AtomicUsize,
    /// Registry roles in shipping code of `mcp_` tools.
    pub dev_roles: dev::DevRoles,
}

impl FakeRisk {
    /// The batch lookup's answer for `tool_ref`: `NOT_FOUND`, a precondition failure, or the info.
    fn batch_answer(&self, tool_ref: &str) -> RiskResult {
        let precondition = if self.needs_reconnect.lock().unwrap().contains(tool_ref) {
            Some("connection_needs_reconnect")
        } else if self.paused.lock().unwrap().contains(tool_ref) {
            Some("tool_paused")
        } else {
            None
        };
        if self.unknown.lock().unwrap().contains(tool_ref) {
            RiskResult::Error(LookupError {
                code: tonic::Code::NotFound as i32,
                message: "unknown".into(),
            })
        } else if let Some(message) = precondition {
            RiskResult::Error(LookupError {
                code: tonic::Code::FailedPrecondition as i32,
                message: message.into(),
            })
        } else {
            RiskResult::Info(self.risk_info(tool_ref))
        }
    }

    fn risk_info(&self, tool_ref: &str) -> ToolRiskInfo {
        let tool_id = tool_ref.split('@').next().unwrap_or(tool_ref);
        let class = if self.read.load(Ordering::SeqCst) {
            RiskClass::Read
        } else if self.irreversible.load(Ordering::SeqCst) {
            RiskClass::WriteIrreversible
        } else if self.spend.load(Ordering::SeqCst) {
            RiskClass::Spend
        } else {
            RiskClass::WriteReversible
        };
        if tool_id == "web_fetch" {
            return ToolRiskInfo {
                tool_id: tool_id.into(),
                version: "1".into(),
                action: "fetch".into(),
                risk_class: class as i32,
                allowed_domains: self.fetch_domains.lock().unwrap().clone(),
                destination_arg: "url".into(),
                max_redirects: 5,
                ..Default::default()
            };
        }
        let mcp = tool_ref.starts_with("mcp_");
        self.dev_roles.apply(ToolRiskInfo {
            tool_id: tool_id.into(),
            version: "1".into(),
            action: "send".into(),
            risk_class: class as i32,
            allowed_domains: vec![if tool_id == "files" {
                "internal:files".into()
            } else if tool_id == "rooms" {
                "internal:rooms".into()
            } else if tool_id == "routines" {
                "internal:routines".into()
            } else if tool_id == "plan" {
                "internal:plan".into()
            } else if tool_id == "memory" {
                "internal:memory".into()
            } else if tool_id == "computer" && self.computer_internal.load(Ordering::SeqCst) {
                "internal:computer".into()
            } else if tool_id == "web_search" {
                "api.search.brave.com".into()
            } else {
                "api.example.com".into()
            }],
            destination_arg: String::new(),
            max_redirects: 0,
            mcp_tool: if mcp && !self.mcp_unnamed.load(Ordering::SeqCst) {
                tool_id.into()
            } else {
                String::new()
            },
            fixed_destination: if mcp {
                REQUEST_DESTINATION.into()
            } else {
                String::new()
            },
            credential_handle: if mcp {
                REQUEST_CREDENTIAL.into()
            } else {
                String::new()
            },
            ..Default::default()
        })
    }
}

#[async_trait]
impl ToolRisk for FakeRisk {
    async fn get_tool_risk(&self, req: GetToolRiskRequest) -> Result<ToolRiskInfo, ClientError> {
        self.single_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(e) = self.single_failure.lock().unwrap().clone() {
            return Err(e);
        }
        Ok(self.risk_info(&req.tool_ref))
    }

    async fn get_tool_risks(
        &self,
        req: GetToolRisksRequest,
    ) -> Result<GetToolRisksResponse, ClientError> {
        self.batch_calls.fetch_add(1, Ordering::SeqCst);
        if self.outage.load(Ordering::SeqCst) {
            return Err(ClientError::Unavailable("registry down".into()));
        }
        let results = req
            .tool_refs
            .iter()
            .map(|r| ToolRiskResult {
                tool_ref: r.clone(),
                result: Some(self.batch_answer(r)),
            })
            .collect();
        Ok(GetToolRisksResponse { results })
    }
}

/// Fake executor counting dispatches.
#[derive(Default)]
pub struct FakeExec {
    pub calls: AtomicUsize,
    /// Last request received.
    pub last: Mutex<Option<ExecuteRequest>>,
    /// Failure answered instead of a result.
    pub fail: Mutex<Option<ClientError>>,
}

#[async_trait]
impl Executor for FakeExec {
    async fn execute(&self, req: ExecuteRequest) -> Result<Vec<u8>, ClientError> {
        *self.last.lock().unwrap() = Some(req);
        self.calls.fetch_add(1, Ordering::SeqCst);
        if let Some(e) = self.fail.lock().unwrap().clone() {
            return Err(e);
        }
        Ok(b"{\"ok\":true}".to_vec())
    }
}

/// Fake judge that allows unless `down` is set.
#[derive(Default)]
pub struct FakeJudge {
    pub down: AtomicBool,
    /// The verdict to answer instead of allow.
    pub verdict: Mutex<Option<JudgeVerdict>>,
    /// The reason to answer beside the verdict.
    pub reason: Mutex<String>,
    /// Number of judge calls received.
    pub calls: AtomicUsize,
    /// Last request received.
    pub last: Mutex<Option<JudgeRequest>>,
}

#[async_trait]
impl IntentJudge for FakeJudge {
    async fn judge(&self, req: JudgeRequest) -> Result<(JudgeVerdict, String), ClientError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        *self.last.lock().unwrap() = Some(req);
        if self.down.load(Ordering::SeqCst) {
            return Err(ClientError::Unavailable("judge down".into()));
        }
        let verdict = self.verdict.lock().unwrap().unwrap_or(JudgeVerdict::Allow);
        Ok((verdict, self.reason.lock().unwrap().clone()))
    }
}

/// Fake `IdP`: token `bad` is invalid; `<sub>` or `<sub>:stepup` yields that subject.
pub struct FakeOidc;

#[async_trait]
impl TokenVerifier for FakeOidc {
    async fn verify(&self, token: &str) -> Result<Identity, OidcError> {
        if token == "bad" {
            return Err(OidcError::Invalid);
        }
        let (sub, stepup) = match token.strip_suffix(":stepup") {
            Some(s) => (s, true),
            None => (token, false),
        };
        let now = i64::try_from(policy_guard::token::unix_now()).unwrap();
        Ok(Identity {
            issuer: "https://idp.test".into(),
            subject: sub.into(),
            acr: stepup.then(|| "stepup".to_string()),
            auth_time: Some(now),
        })
    }
}

/// Fake user directory keyed by subject.
#[derive(Default)]
pub struct FakeUsers {
    pub users: Mutex<std::collections::HashMap<String, (String, String)>>,
    /// When set, `account_status` reports the registry unavailable.
    pub down: AtomicBool,
    /// How many times `account_status` was called.
    pub status_calls: AtomicUsize,
}

impl FakeUsers {
    pub fn link(&self, subject: &str, user_id: &str) {
        self.link_with_status(subject, user_id, "approved");
    }

    pub fn link_with_status(&self, subject: &str, user_id: &str, status: &str) {
        self.users
            .lock()
            .unwrap()
            .insert(subject.into(), (user_id.into(), status.into()));
    }
}

#[async_trait]
impl UserDirectory for FakeUsers {
    async fn resolve_user(&self, _: &str, subject: &str) -> Result<ResolvedUser, ClientError> {
        let found = self.users.lock().unwrap().get(subject).cloned();
        found
            .map(|(user_id, status)| ResolvedUser { user_id, status })
            .ok_or(ClientError::NotFound)
    }

    /// Like the registry: an unlinked user reads as `pending`.
    async fn account_status(&self, user_id: &str) -> Result<String, ClientError> {
        self.status_calls.fetch_add(1, Ordering::SeqCst);
        if self.down.load(Ordering::SeqCst) {
            return Err(ClientError::Unavailable("registry down".into()));
        }
        let users = self.users.lock().unwrap();
        let found = users.values().find(|(id, _)| id == user_id);
        Ok(found.map_or_else(|| "pending".into(), |(_, status)| status.clone()))
    }
}

/// Fake Temporal recording `(task_id, approval_id, approved)` signals.
#[derive(Default)]
pub struct FakeSignals {
    pub sent: Mutex<Vec<(String, String, bool)>>,
    pub fail: AtomicBool,
}

#[async_trait]
impl WorkflowSignals for FakeSignals {
    async fn signal_approval(
        &self,
        task: &str,
        approval: &str,
        ok: bool,
    ) -> Result<(), ClientError> {
        if self.fail.load(Ordering::SeqCst) {
            return Err(ClientError::Unavailable("temporal down".into()));
        }
        self.sent
            .lock()
            .unwrap()
            .push((task.into(), approval.into(), ok));
        Ok(())
    }
}

/// Deps plus handles on the fakes.
pub struct Harness {
    pub deps: Deps,
    pub principals: Arc<FakePrincipals>,
    pub risk: Arc<FakeRisk>,
    pub exec: Arc<FakeExec>,
    pub judge: Arc<FakeJudge>,
    pub users: Arc<FakeUsers>,
    pub signals: Arc<FakeSignals>,
}

impl Harness {
    pub fn new(store: Store) -> Self {
        let principals = Arc::new(FakePrincipals {
            grant_mode: Mutex::new(GrantMode::Allow),
            outage: Mutex::new(false),
            extra_grants: Mutex::new(vec![]),
            list_grants_calls: AtomicUsize::new(0),
            not_owned: Mutex::new(HashSet::new()),
            outage_for: Mutex::new(HashSet::new()),
        });
        let risk = Arc::new(FakeRisk::default());
        let exec = Arc::new(FakeExec::default());
        let judge = Arc::new(FakeJudge::default());
        let users = Arc::new(FakeUsers::default());
        let signals = Arc::new(FakeSignals::default());
        let key = SigningKey::from_secret_bytes("test", &[5u8; 32]).unwrap();
        let ring = Keyring::new(vec![LoadedKey {
            signing: key,
            not_before: 0,
            not_after: 4_000_000_000,
        }]);
        let deps = Deps {
            store,
            principals: principals.clone(),
            tool_risk: risk.clone(),
            executor: exec.clone(),
            judge: judge.clone(),
            keyring: SharedKeyring::new(ring),
            approval_ttl_secs: 3600,
            computer_decision_ttl_secs: 60,
            sub_agent_max_concurrent: 20,
            sub_agent_max_depth: 2,
            sub_agent_max_total: 50,
            oidc: Arc::new(FakeOidc),
            step_up: StepUp {
                acr: "stepup".into(),
                max_age_secs: 300,
            },
            users: users.clone(),
            signals: signals.clone(),
            gate_mode: policy_guard::config::GateMode::Off,
            vm_gate_mode: policy_guard::config::GateMode::Off,
            routine_grant_mode: policy_guard::config::GateMode::Off,
            vm_gate_report: policy_guard::api::report_gate_mode::GateReport::default(),
        };
        Self {
            deps,
            principals,
            risk,
            exec,
            judge,
            users,
            signals,
        }
    }

    pub fn dispatches(&self) -> usize {
        self.exec.calls.load(Ordering::SeqCst)
    }
}

/// A seeded user/agent/task in the database.
pub struct Seed {
    pub pool: PgPool,
    pub user: String,
    pub agent: String,
    pub task: String,
}

fn ulid() -> String {
    ulid::Ulid::generate().to_string()
}

/// Login the Guard runs as in production; the pool `connect` returns logs in as it.
pub const GUARD_LOGIN: &str = "magnet_policy_guard";
/// Environment variable holding `GUARD_LOGIN`'s password.
const GUARD_PASSWORD_VAR: &str = "POLICY_GUARD_DB_PASSWORD";
/// Role seeding runs as: the migrator, which may write the other services' tables.
const SEED_ROLE: &str = "magnet";

/// Connects to `DATABASE_URL`'s database as `GUARD_LOGIN` (password `POLICY_GUARD_DB_PASSWORD`),
/// so the code under test has only the Guard's own grants; `None` (with a note) when unset.
/// Panics instead when `REQUIRE_INTEGRATION_SERVICES=1`, so CI never skips silently.
/// Refuses non-`_test` databases: `service_kit::test_db::database_url` panics on them.
pub async fn connect() -> Option<PgPool> {
    let Some(url) = service_kit::test_db::database_url() else {
        assert!(
            std::env::var("REQUIRE_INTEGRATION_SERVICES").as_deref() != Ok("1"),
            "DATABASE_URL must be set when REQUIRE_INTEGRATION_SERVICES=1"
        );
        eprintln!("DATABASE_URL unset: skipping DB test");
        return None;
    };
    let role = test_role();
    eprintln!("DB TEST EXECUTING against DATABASE_URL as login {GUARD_LOGIN}, role {role}");
    let pool = pinned_pool(4, role)
        .connect_with(guard_options(&url))
        .await
        .unwrap();
    assert_test_db(&pool).await;
    Some(pool)
}

/// `url`'s server and database with `GUARD_LOGIN` and its password from the environment.
fn guard_options(url: &str) -> PgConnectOptions {
    let password = std::env::var(GUARD_PASSWORD_VAR).unwrap_or_else(|_| {
        panic!("{GUARD_PASSWORD_VAR} must be set: the DB tests log in as {GUARD_LOGIN}")
    });
    url.parse::<PgConnectOptions>()
        .expect("DATABASE_URL is not a valid Postgres URL")
        .username(GUARD_LOGIN)
        .password(&password)
}

/// Pool options whose every connection runs `SET ROLE role` and refuses a role that bypasses RLS.
fn pinned_pool(max: u32, role: String) -> PgPoolOptions {
    PgPoolOptions::new()
        .max_connections(max)
        .after_connect(move |conn, _meta| {
            let role = role.clone();
            Box::pin(async move {
                // Row-level security is bypassed by superusers and BYPASSRLS roles, so
                // pin every connection to the unprivileged application role.
                sqlx::query(sqlx::AssertSqlSafe(format!("SET ROLE \"{role}\"")))
                    .execute(&mut *conn)
                    .await?;
                let (superuser, bypassrls): (bool, bool) = sqlx::query_as(
                    "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user",
                )
                .fetch_one(&mut *conn)
                .await?;
                assert!(
                    !superuser && !bypassrls,
                    "DB test role {role:?} must not be SUPERUSER or BYPASSRLS (RLS assertions \
                     would mean nothing); set GUARD_TEST_DB_ROLE to e.g. magnet_policy_guard"
                );
                Ok(())
            })
        })
}

/// A one-connection pool on `DATABASE_URL` as `SEED_ROLE`, for seeding the other services' rows
/// the Guard's own login may not write. A pool per call: a pool is bound to the test's runtime.
async fn seed_pool() -> PgPool {
    let url = service_kit::test_db::database_url().expect("DATABASE_URL must be set to seed");
    pinned_pool(1, SEED_ROLE.into())
        .connect(&url)
        .await
        .unwrap()
}

/// Asks the server which database `pool` is connected to and panics unless it is a `_test` one.
/// Runs right after the pool is created, before any other query.
async fn assert_test_db(pool: &PgPool) {
    let (db,): (String,) = sqlx::query_as("SELECT current_database()")
        .fetch_one(pool)
        .await
        .expect("could not ask the server for its database name");
    service_kit::test_db::assert_test_database(&db);
}

/// Role the code under test runs as: `GUARD_TEST_DB_ROLE`, default `GUARD_LOGIN`.
/// Must be a plain identifier because it is interpolated into `SET ROLE`.
fn test_role() -> String {
    let role = std::env::var("GUARD_TEST_DB_ROLE").unwrap_or_else(|_| GUARD_LOGIN.into());
    let mut chars = role.chars();
    let valid = chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
    assert!(
        valid,
        "GUARD_TEST_DB_ROLE {role:?} must be a plain identifier ([A-Za-z_][A-Za-z0-9_]*)"
    );
    role
}

impl Seed {
    /// Seeds a task with unique ids.
    pub async fn new(pool: PgPool) -> Self {
        let s = Self {
            pool,
            user: ulid(),
            agent: ulid(),
            task: ulid(),
        };
        s.insert_task().await;
        s
    }

    /// Another agent and task of the same user.
    pub async fn sibling(&self) -> Self {
        let s = Self {
            pool: self.pool.clone(),
            user: self.user.clone(),
            agent: ulid(),
            task: ulid(),
        };
        s.insert_task().await;
        s
    }

    async fn insert_task(&self) {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, \
             definition_version) VALUES ($1::text, $2::text, $3::text, 'normal', 0, $4)",
        )
        .bind(&self.task)
        .bind(&self.agent)
        .bind(&self.user)
        .bind(DEF_VERSION)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    /// A tenant-scoped transaction as `SEED_ROLE`, not on `self.pool` (the Guard's login).
    pub async fn tx(&self) -> sqlx::Transaction<'static, sqlx::Postgres> {
        let mut tx = seed_pool().await.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(&self.user)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx
    }

    /// Runs one tenant-scoped statement.
    pub async fn exec(&self, sql: impl sqlx::SqlSafeStr, bind: &str) {
        let mut tx = self.tx().await;
        sqlx::query(sql).bind(bind).execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn set_approval_status(&self, request_id: &str, status: &str) {
        let mut tx = self.tx().await;
        sqlx::query("UPDATE policy.approval SET status = $1 WHERE request_id = $2::text")
            .bind(status)
            .bind(request_id)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn expire_approval(&self, request_id: &str) {
        self.exec(
            "UPDATE policy.approval SET expires_at = now() - interval '1 second' \
             WHERE request_id = $1::text",
            request_id,
        )
        .await;
    }

    /// A user-scope `ask` rule matching every action.
    pub async fn add_rule(&self, mode: &str, always_ask: bool) {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO policy.policy_rule (id, user_id, scope, conditions, mode, always_ask) \
             VALUES ($1::text, (SELECT current_setting('app.user_id')), 'user', '{}'::jsonb, \
             $2, $3)",
        )
        .bind(ulid())
        .bind(mode)
        .bind(always_ask)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn add_deny_rule(&self) {
        self.exec(
            "INSERT INTO policy.policy_rule (id, user_id, scope, conditions, mode, always_ask) \
             VALUES ($1::text, (SELECT current_setting('app.user_id')), 'user', '{}'::jsonb, \
             'deny', false)",
            &ulid(),
        )
        .await;
    }

    /// Rows of `table` visible to this user (tenant-scoped).
    pub async fn count_rows(&self, table: &'static str) -> i64 {
        let mut tx = self.tx().await;
        let (n,): (i64,) =
            sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        tx.rollback().await.unwrap();
        n
    }

    /// Payloads of this task's `event_type` events, oldest first (tenant-scoped).
    pub async fn task_events(&self, event_type: &str) -> Vec<serde_json::Value> {
        let mut tx = self.tx().await;
        let rows: Vec<(serde_json::Value,)> = sqlx::query_as(
            "SELECT payload FROM event_log.event WHERE task_id = $1::text AND type = $2 \
             ORDER BY occurred_at, id",
        )
        .bind(&self.task)
        .bind(event_type)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        rows.into_iter().map(|(p,)| p).collect()
    }

    /// `(source, trust)` of this task's `event_type` events.
    pub async fn task_event_origins(&self, event_type: &str) -> Vec<(String, String)> {
        let mut tx = self.tx().await;
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT source, trust FROM event_log.event WHERE task_id = $1::text AND type = $2",
        )
        .bind(&self.task)
        .bind(event_type)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        rows
    }

    /// Removes seeded rows (the append-only event log cannot be cleaned).
    pub async fn cleanup(&self) {
        for table in [
            "policy.policy_decision",
            "policy.approval",
            "policy.execution_token",
            "policy.policy_rule",
            "policy.user_skip_all",
            "policy.agent_gate_override",
            "runtime.task",
        ] {
            let mut tx = self.tx().await;
            sqlx::query(sqlx::AssertSqlSafe(format!("DELETE FROM {table}")))
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        }
    }

    /// An `allow` grant of `tool_id` for this agent, as the Agent Registry's sync writes it, listing
    /// every action the tests propose (a NULL list covers no action since #830).
    pub async fn add_grant(&self, tool_id: &str) {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO policy.\"grant\" (agent_id, tool_id, mode, user_id, actions) \
             VALUES ($1::text, $2, 'allow', $3::text, $4)",
        )
        .bind(&self.agent)
        .bind(tool_id)
        .bind(&self.user)
        .bind(every_test_actions())
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    /// Sets the `actions` list of this agent's grant of `tool_id` (NULL when `None`: legacy).
    pub async fn set_grant_actions(&self, tool_id: &str, actions: Option<&[&str]>) {
        let list: Option<Vec<String>> =
            actions.map(|a| a.iter().map(|s| (*s).to_string()).collect());
        let mut tx = self.tx().await;
        sqlx::query(
            "UPDATE policy.\"grant\" SET actions = $3 WHERE agent_id = $1::text AND tool_id = $2",
        )
        .bind(&self.agent)
        .bind(tool_id)
        .bind(list)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    /// Deletes this agent's grant of `tool_id`.
    pub async fn remove_grant(&self, tool_id: &str) {
        let mut tx = self.tx().await;
        sqlx::query("DELETE FROM policy.\"grant\" WHERE agent_id = $1::text AND tool_id = $2")
            .bind(&self.agent)
            .bind(tool_id)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    /// Removes every grant of this user (the tenant-scoped cleanup of `add_grant`).
    pub async fn cleanup_grants(&self) {
        let mut tx = self.tx().await;
        sqlx::query("DELETE FROM policy.\"grant\"")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    /// The default agent-scope always-ask rule for `files@*:delete`, exactly as the registry
    /// sync writes it with the agent's `files` grant.
    pub async fn add_default_files_delete_rule(&self) {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO policy.policy_rule (id, user_id, scope, scope_ref, conditions, mode, \
             always_ask) VALUES ($1::text, $2::text, 'agent', $3, \
             '{\"tool_ref\":\"files@*:delete\"}'::jsonb, 'ask', true)",
        )
        .bind(ulid())
        .bind(&self.user)
        .bind(&self.agent)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    /// Switches this seed's task to proactive mode.
    pub async fn make_proactive(&self) {
        self.exec(
            "UPDATE runtime.task SET mode = 'proactive' WHERE id = $1::text",
            &self.task,
        )
        .await;
    }

    /// A tool-scope rule on `tool_id`.
    pub async fn add_tool_rule(&self, mode: &str, tool_id: &str) {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO policy.policy_rule (id, user_id, scope, scope_ref, conditions, mode, \
             always_ask) VALUES ($1::text, (SELECT current_setting('app.user_id')), 'tool', $2, \
             '{}'::jsonb, $3, false)",
        )
        .bind(ulid())
        .bind(tool_id)
        .bind(mode)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    /// A `TOOL_CALL` request for the `computer` tool with a fresh request id.
    pub fn computer_request(&self) -> ActionRequest {
        let mut req = self.request();
        req.tool_ref = "computer@1:click".into();
        req.arguments = br#"{"x":1,"y":2}"#.to_vec();
        req
    }

    /// `cleanup`, plus the Computer Runtime's execution rows.
    pub async fn cleanup_with_executions(&self) {
        let mut tx = self.tx().await;
        sqlx::query("DELETE FROM computer.action_execution")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        self.cleanup().await;
    }

    /// A `MESSAGE` request to `agent:<recipient_id>` carrying only the text hash.
    pub fn message_request(&self, recipient_id: &str) -> ActionRequest {
        let arguments = format!(
            r#"{{"in_reply_to":null,"priority":"normal","recipient_agent_id":"{recipient_id}","text_sha256":"{MESSAGE_TEXT_SHA256}"}}"#
        );
        ActionRequest {
            kind: ActionKind::Message as i32,
            tool_ref: MESSAGE_TOOL_REF.into(),
            arguments: arguments.into_bytes(),
            destination: format!("agent:{recipient_id}"),
            credential_handle: String::new(),
            ..self.request()
        }
    }

    /// A `TOOL_CALL` request for this task with a fresh request id.
    pub fn request(&self) -> ActionRequest {
        ActionRequest {
            request_id: ulid(),
            task_id: self.task.clone(),
            agent_id: self.agent.clone(),
            definition_version: DEF_VERSION.to_string(),
            kind: ActionKind::ToolCall as i32,
            tool_ref: TOOL_REF.into(),
            arguments: br#"{"to":"a@b.c"}"#.to_vec(),
            destination: REQUEST_DESTINATION.into(),
            credential_handle: REQUEST_CREDENTIAL.into(),
            taint: vec![],
            justification: String::new(),
            unattended: false,
            origin_json: None,
            sub_agent_id: None,
        }
    }
}

/// Parks the agent's computer input lock in `state` (`user` hands the desktop to the user).
pub async fn set_control_lock(seed: &Seed, state: &str) {
    let mut tx = seed.tx().await;
    // The lock's RLS check requires the agent to be a registry agent of this user.
    for sql in [
        "INSERT INTO registry.\"user\" (id, username) VALUES ($1::public.ulid, $1) \
         ON CONFLICT DO NOTHING",
        "INSERT INTO registry.agent (id, owner_id) VALUES ($2::public.ulid, $1::public.ulid) \
         ON CONFLICT DO NOTHING",
    ] {
        sqlx::query(sql)
            .bind(&seed.user)
            .bind(&seed.agent)
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    sqlx::query(
        "INSERT INTO computer.control_lock (user_id, agent_id, state, holder) \
         VALUES ($1::public.ulid, $2::public.ulid, $3, \
                 CASE WHEN $3 IN ('user', 'handoff_pending') THEN $1::public.ulid ELSE $2::public.ulid END) \
         ON CONFLICT (user_id, agent_id) DO UPDATE SET state = $3, holder = EXCLUDED.holder",
    )
    .bind(&seed.user)
    .bind(&seed.agent)
    .bind(state)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// A store whose pool never connects (for tests that must not reach the database).
pub fn lazy_store() -> Store {
    let pool = PgPoolOptions::new()
        .connect_lazy("postgres://unused@127.0.0.1:1/none")
        .unwrap();
    Store::from_pool(pool)
}

/// A fresh ULID.
pub fn new_id() -> String {
    ulid()
}
