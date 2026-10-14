//! Shared fakes and database seeding for the integration tests.
#![allow(dead_code)]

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
use policy_guard::clients::{ClientError, Executor, IntentJudge, Principals, ToolRisk};
use policy_guard::store::Store;
use policy_guard::token::{Keyring, LoadedKey, SharedKeyring};
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;

/// Tool used by the default request.
pub const TOOL_REF: &str = "mail@1:send";
/// Definition version pinned on seeded tasks.
pub const DEF_VERSION: i32 = 3;

/// Fake Agent Registry.
pub struct FakePrincipals {
    pub grant_mode: Mutex<GrantMode>,
    pub outage: Mutex<bool>,
    /// Extra per-tool grants returned besides the `mail` grant.
    pub extra_grants: Mutex<Vec<(String, GrantMode)>>,
    pub list_grants_calls: AtomicUsize,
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
        Ok(AgentPrincipal {
            agent_id: req.agent_id,
            user_id: req.user_id,
            status: "active".into(),
            active_definition_version: DEF_VERSION.to_string(),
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
                })
                .collect(),
        })
    }
}

/// Fake tool registry; reports a read tool when `read` is set.
#[derive(Default)]
pub struct FakeRisk {
    pub read: AtomicBool,
    /// Refs answered with `NOT_FOUND`.
    pub unknown: Mutex<HashSet<String>>,
    pub outage: AtomicBool,
    pub single_calls: AtomicUsize,
    pub batch_calls: AtomicUsize,
}

impl FakeRisk {
    fn risk_info(&self, tool_ref: &str) -> ToolRiskInfo {
        let tool_id = tool_ref.split('@').next().unwrap_or(tool_ref);
        let class = if self.read.load(Ordering::SeqCst) {
            RiskClass::Read
        } else {
            RiskClass::WriteReversible
        };
        ToolRiskInfo {
            tool_id: tool_id.into(),
            version: "1".into(),
            action: "send".into(),
            risk_class: class as i32,
            allowed_domains: vec!["api.example.com".into()],
        }
    }
}

#[async_trait]
impl ToolRisk for FakeRisk {
    async fn get_tool_risk(&self, req: GetToolRiskRequest) -> Result<ToolRiskInfo, ClientError> {
        self.single_calls.fetch_add(1, Ordering::SeqCst);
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
        let unknown = self.unknown.lock().unwrap();
        let results = req
            .tool_refs
            .iter()
            .map(|r| ToolRiskResult {
                tool_ref: r.clone(),
                result: Some(if unknown.contains(r) {
                    RiskResult::Error(LookupError {
                        code: tonic::Code::NotFound as i32,
                        message: "unknown".into(),
                    })
                } else {
                    RiskResult::Info(self.risk_info(r))
                }),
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
}

#[async_trait]
impl Executor for FakeExec {
    async fn execute(&self, req: ExecuteRequest) -> Result<Vec<u8>, ClientError> {
        *self.last.lock().unwrap() = Some(req);
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(b"{\"ok\":true}".to_vec())
    }
}

/// Fake judge that allows unless `down` is set.
#[derive(Default)]
pub struct FakeJudge {
    pub down: AtomicBool,
}

#[async_trait]
impl IntentJudge for FakeJudge {
    async fn judge(&self, _: JudgeRequest) -> Result<JudgeVerdict, ClientError> {
        if self.down.load(Ordering::SeqCst) {
            return Err(ClientError::Unavailable("judge down".into()));
        }
        Ok(JudgeVerdict::Allow)
    }
}

/// Deps plus handles on the fakes.
pub struct Harness {
    pub deps: Deps,
    pub principals: Arc<FakePrincipals>,
    pub risk: Arc<FakeRisk>,
    pub exec: Arc<FakeExec>,
    pub judge: Arc<FakeJudge>,
}

impl Harness {
    pub fn new(store: Store) -> Self {
        let principals = Arc::new(FakePrincipals {
            grant_mode: Mutex::new(GrantMode::Allow),
            outage: Mutex::new(false),
            extra_grants: Mutex::new(vec![]),
            list_grants_calls: AtomicUsize::new(0),
        });
        let risk = Arc::new(FakeRisk::default());
        let exec = Arc::new(FakeExec::default());
        let judge = Arc::new(FakeJudge::default());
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
        };
        Self {
            deps,
            principals,
            risk,
            exec,
            judge,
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
    ulid::Ulid::new().to_string()
}

/// Connects to `DATABASE_URL`; `None` (with a note) when unset.
pub async fn connect() -> Option<PgPool> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL unset: skipping DB test");
        return None;
    };
    eprintln!("DB TEST EXECUTING against DATABASE_URL");
    Some(
        PgPoolOptions::new()
            .max_connections(4)
            .connect(&url)
            .await
            .unwrap(),
    )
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
        let mut tx = s.tx().await;
        sqlx::query(
            "INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, \
             definition_version) VALUES ($1::text, $2::text, $3::text, 'normal', 0, $4)",
        )
        .bind(&s.task)
        .bind(&s.agent)
        .bind(&s.user)
        .bind(DEF_VERSION)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        s
    }

    pub async fn tx(&self) -> sqlx::Transaction<'static, sqlx::Postgres> {
        let mut tx = self.pool.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(&self.user)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx
    }

    /// Runs one tenant-scoped statement.
    pub async fn exec(&self, sql: &str, bind: &str) {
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

    pub async fn add_deny_rule(&self) {
        self.exec(
            "INSERT INTO policy.policy_rule (id, user_id, scope, conditions, mode, always_ask) \
             VALUES ($1::text, (SELECT current_setting('app.user_id')), 'user', '{}'::jsonb, \
             'deny', false)",
            &ulid(),
        )
        .await;
    }

    /// Removes seeded rows (the append-only event log cannot be cleaned).
    pub async fn cleanup(&self) {
        for table in [
            "policy.policy_decision",
            "policy.approval",
            "policy.execution_token",
            "policy.policy_rule",
            "runtime.task",
        ] {
            let mut tx = self.tx().await;
            sqlx::query(&format!("DELETE FROM {table}"))
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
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
            destination: "https://api.example.com/v1/send".into(),
            credential_handle: "h1".into(),
            taint: vec![],
            justification: String::new(),
        }
    }
}

/// A store whose pool never connects (for tests that must not reach the database).
pub fn lazy_store() -> Store {
    let pool = PgPoolOptions::new()
        .connect_lazy("postgres://unused@127.0.0.1:1/none")
        .unwrap();
    Store::from_pool(pool)
}
