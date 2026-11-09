//! The destination gate's test fixture: a harness in one gate mode with a task in a run.
#![allow(clippy::result_large_err)]

use std::sync::atomic::Ordering;

use guard_proto::guard::v1::{
    ActionOutcome, ActionRequest, ApprovalScope, CheckEgressRequest, DecideApprovalRequest,
    EgressDecision, GrantMode, Outcome, RaiseEgressApprovalRequest, RaiseEgressApprovalResponse,
};
use policy_guard::api::{check_egress, decide_approval, propose_action, raise_egress_approval};
use policy_guard::config::GateMode;
use policy_guard::eval::gate::{REASON_NOT_ALLOWED, STAGE_GATE};
use policy_guard::store::{NewRunGrant, Store};

use super::{connect, new_id, Harness, Seed};

pub const TOKEN: &str = "sub-user";
pub const STEP_UP_TOKEN: &str = "sub-user:stepup";
pub const FETCH_HOST: &str = "docs.example.com";
pub const FETCH_URL: &str = "https://Docs.Example.com./page";
pub const SEARCH_URL: &str = "https://api.search.brave.com/res/v1/web/search";
pub const CONNECTOR_HOST: &str = "api.example.com";
pub const TTL_SECS: i64 = 3600;
pub const EXPIRED_TTL_SECS: i64 = -1;

pub struct Fixture {
    pub h: Harness,
    pub seed: Seed,
    pub run: String,
}

impl Fixture {
    /// `mode`, an agent whose `mail` grant is private data, and a running task in a run.
    pub async fn new(mode: GateMode) -> Option<Self> {
        let pool = connect().await?;
        let mut h = Harness::new(Store::from_pool(pool.clone()));
        h.deps.gate_mode = mode;
        let seed = Seed::new(pool).await;
        h.users.link(TOKEN, &seed.user);
        *h.risk.fetch_domains.lock().unwrap() = vec!["*".into()];
        h.principals.extra_grants.lock().unwrap().extend([
            ("web_fetch".to_string(), GrantMode::Allow),
            ("web_search".to_string(), GrantMode::Allow),
        ]);
        let run = new_id();
        set_task_run(&seed, &seed.task, &run, "running").await;
        Some(Self { h, seed, run })
    }

    pub fn fetch(&self) -> ActionRequest {
        fetch_of(&self.seed)
    }

    pub fn search(&self) -> ActionRequest {
        let mut req = self.seed.request();
        req.tool_ref = "web_search@1:search".into();
        req.destination = SEARCH_URL.into();
        req.arguments = br#"{"query":"secret plans"}"#.to_vec();
        req.credential_handle = "web-search".into();
        req
    }

    pub fn read_tools(&self) {
        self.h.risk.read.store(true, Ordering::SeqCst);
    }

    pub async fn propose(&self, req: ActionRequest) -> ActionOutcome {
        let agent = req.agent_id.clone();
        propose_action(&self.h.deps, &agent, req).await.unwrap()
    }

    pub fn judge_calls(&self) -> usize {
        self.h.judge.calls.load(Ordering::SeqCst)
    }

    pub async fn grant(&self, agent: &str, run: &str, host: &str, ttl_secs: i64) {
        let grant = NewRunGrant {
            user_id: self.seed.user.clone(),
            agent_id: agent.into(),
            run_id: run.into(),
            host: Some(host.into()),
            tool_class: None,
            ttl_secs,
        };
        self.h.deps.store.insert_run_grant(&grant).await.unwrap();
    }

    pub async fn allowlist(&self, host: &str) {
        let mut tx = self.seed.tx().await;
        sqlx::query(
            "INSERT INTO policy.destination_allow (user_id, agent_id, host, source) \
             VALUES ($1::text, NULL, $2, 'user')",
        )
        .bind(&self.seed.user)
        .bind(host)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn hash_of(&self, approval_id: &str) -> String {
        let mut tx = self.seed.tx().await;
        let (hash,): (String,) = sqlx::query_as(
            "SELECT encode(action_hash, 'hex') FROM policy.approval WHERE id = $1::text",
        )
        .bind(approval_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        hash
    }

    pub async fn decide(
        &self,
        approval_id: &str,
        approve: bool,
        token: &str,
        scope: ApprovalScope,
    ) -> Result<(), tonic::Status> {
        let req = DecideApprovalRequest {
            approval_id: approval_id.into(),
            approve,
            action_hash: self.hash_of(approval_id).await,
            user_oidc_token: token.into(),
            scope: scope as i32,
        };
        decide_approval(&self.h.deps, req).await.map(|_| ())
    }

    pub async fn grants(&self, agent: &str, run: &str) -> Vec<String> {
        let store = &self.h.deps.store;
        let rows = store.run_grants(&self.seed.user, agent, run).await.unwrap();
        rows.into_iter().filter_map(|r| r.host).collect()
    }

    /// Whether `CheckEgress` lets this fixture's agent reach `host` with no port named.
    pub async fn egress_decision(&self, host: &str) -> EgressDecision {
        self.egress_decision_on(host, 0).await
    }

    /// Whether `CheckEgress` lets this fixture's agent reach `host` on `port`.
    pub async fn egress_decision_on(&self, host: &str, port: u32) -> EgressDecision {
        let req = CheckEgressRequest {
            user_id: self.seed.user.clone(),
            agent_id: self.seed.agent.clone(),
            host: host.into(),
            port,
        };
        let out = check_egress(&self.h.deps, req).await.unwrap();
        out.decision()
    }

    pub async fn egress_allowed(&self, host: &str) -> bool {
        self.egress_decision(host).await == EgressDecision::Allow
    }

    pub async fn raise(&self, agent: &str, host: &str) -> RaiseEgressApprovalResponse {
        self.raise_on(agent, host, 0).await
    }

    /// `RaiseEgressApproval` for `host` on `port`.
    pub async fn raise_on(
        &self,
        agent: &str,
        host: &str,
        port: u32,
    ) -> RaiseEgressApprovalResponse {
        let req = RaiseEgressApprovalRequest {
            user_id: self.seed.user.clone(),
            agent_id: agent.into(),
            host: host.into(),
            port,
        };
        raise_egress_approval(&self.h.deps, req).await.unwrap()
    }

    /// A new `queued` task of this agent in `run`; returns its id.
    pub async fn task_in_run(&self, run: &str) -> String {
        let id = new_id();
        let mut tx = self.seed.tx().await;
        sqlx::query(
            "INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, \
             status, run_id) VALUES ($1::text, $2::text, $3::text, 'normal', 0, 'queued', $4::text)",
        )
        .bind(&id)
        .bind(&self.seed.agent)
        .bind(&self.seed.user)
        .bind(run)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        id
    }

    /// The host named by the event an unattended refusal appended for this task.
    pub async fn refused_host_event(&self) -> String {
        let mut tx = self.seed.tx().await;
        let (host,): (String,) = sqlx::query_as(
            "SELECT payload->>'host' FROM event_log.event \
             WHERE type = 'policy.destination_refused' AND task_id = $1::text",
        )
        .bind(&self.seed.task)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        host
    }

    pub async fn pending_cards(&self) -> i64 {
        let mut tx = self.seed.tx().await;
        let (n,): (i64,) = sqlx::query_as(
            "SELECT count(*) FROM policy.approval \
             WHERE action->>'kind' = 'EGRESS' AND status = 'pending'",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        n
    }
}

pub async fn set_task_run(seed: &Seed, task: &str, run: &str, status: &str) {
    let mut tx = seed.tx().await;
    sqlx::query("UPDATE runtime.task SET status = $1, run_id = $2::text WHERE id = $3::text")
        .bind(status)
        .bind(run)
        .bind(task)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

pub fn assert_gate_ask(out: &ActionOutcome) {
    assert_eq!(out.outcome, Outcome::Ask as i32, "{out:?}");
    assert_eq!(
        (out.stage.as_str(), out.reason.as_str()),
        (STAGE_GATE, REASON_NOT_ALLOWED)
    );
    assert_ne!(out.approval_id, "");
}

pub fn assert_allow(out: &ActionOutcome) {
    assert_eq!(out.outcome, Outcome::Allow as i32, "{out:?}");
}

/// What a decision looks like to the caller, without its generated ids.
pub fn shape(out: &ActionOutcome) -> (i32, String, String, bool) {
    (
        out.outcome,
        out.stage.clone(),
        out.reason.clone(),
        out.approval_id.is_empty(),
    )
}

/// A `web_fetch` of the test URL by `seed`'s agent.
pub fn fetch_of(seed: &Seed) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = "web_fetch@1:fetch".into();
    req.destination = FETCH_URL.into();
    req.arguments = format!(r#"{{"url":"{FETCH_URL}"}}"#).into_bytes();
    req.credential_handle = String::new();
    req
}

/// A `files` read by `seed`'s agent: an action with no host.
pub fn files_read(seed: &Seed) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = "files@1:read".into();
    req.destination = "internal:files".into();
    req.arguments = br#"{"path":"a.txt"}"#.to_vec();
    req.credential_handle = String::new();
    req
}
