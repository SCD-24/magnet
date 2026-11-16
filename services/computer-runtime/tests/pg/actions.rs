//! Computer actions against Postgres: decisions are executed once and every refusal is audited.

use std::sync::Arc;

use async_trait::async_trait;
use computer_runtime::clock::Clock;
use computer_runtime::control::{Action, LockRow, LockStore, Next};
use computer_runtime::desktop::{AgentOutput, FakeDesktopDriver};
use computer_runtime::execute::{
    hash_of, input_of, ActionRequest, ActionStore, Claim, Outcome, Reason,
};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::pg::PgStore;
use computer_runtime::store::StoreError;
use sqlx::postgres::PgPool;
use tokio::sync::{mpsc, Notify};
use tonic::Code;

use crate::common::actions::{signed_request, Call};
use crate::common::pg::{env, read_events, seed, ulid, vms_undisturbed, Env};
use crate::common::{scoped, IMAGE};

/// Seeds an `outcome` decision for `user`'s `agent` with the Action Hash of a click, decided
/// `age` seconds before the test clock; returns the request that executes it.
pub(crate) async fn seed_decision(
    e: &Env,
    user: &str,
    agent: &str,
    outcome: &str,
    age: i64,
) -> ActionRequest {
    let (decision, request, task) = (ulid(), ulid(), ulid());
    let tool = "computer@1:click";
    let hash = hash_of(
        user,
        agent,
        &task,
        tool,
        "",
        "",
        &serde_json::json!({ "button": "1" }),
    );
    // Decisions are written by the policy engine, whose table owner is the only role that may.
    let mut tx = scoped(&e.admin, "policy_owner", user).await;
    sqlx::query(
        "INSERT INTO policy.policy_decision (id, user_id, agent_id, task_id, action_hash, \
         outcome, stage, reason, decided_at, request_id, tool_ref) \
         VALUES ($1::text, $2::text, $3::text, $4::text, $5, $6, 's', 'r', \
         to_timestamp($7::bigint), $8::text, $9)",
    )
    .bind(&decision)
    .bind(user)
    .bind(agent)
    .bind(&task)
    .bind(hash.to_vec())
    .bind(outcome)
    .bind(e.clock.now_secs() - age)
    .bind(&request)
    .bind(tool)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    signed_request(&Call {
        decision_id: decision,
        request_id: request,
        task_id: task,
        user_id: user.into(),
        agent_id: agent.into(),
        tool_ref: tool.into(),
        destination: String::new(),
        credential_handle: String::new(),
        arguments: serde_json::json!({ "button": "1" }),
        iat: e.clock.now_secs() - age,
    })
}

/// A value-free outcome summary of a successful click.
pub(crate) fn summary() -> serde_json::Value {
    serde_json::json!({
        "call_shape": { "program": "computer@1:click", "subcommand": null,
                        "names": ["button"], "segments": 1 },
        "status": "ok",
        "error_class": null,
        "duration_ms": 3,
    })
}

pub(crate) fn click() -> computer_runtime::execute::Input {
    input_of("computer@1:click", &serde_json::json!({ "button": "1" })).unwrap()
}

/// `(type, reason)` of the action audit events of `agent`, with the payload checked to carry no
/// arguments.
pub(crate) async fn action_events(
    pool: &PgPool,
    user: &str,
    agent: &str,
) -> Vec<(String, Option<String>)> {
    let rows: Vec<(String, serde_json::Value)> = read_events(
        pool,
        user,
        "SELECT type, payload FROM event_log.event WHERE agent_id = $1::text \
         AND type IN ('computer.action_executed', 'computer.action_refused') \
         AND source = 'computer-runtime' AND trust = 'system' ORDER BY id::text COLLATE \"C\"",
        agent,
    )
    .await;
    rows.into_iter()
        .map(|(t, p)| {
            assert!(p.get("arguments").is_none());
            (t, p["reason"].as_str().map(str::to_string))
        })
        .collect()
}

/// `(task_id, payload)` of the `tool.outcome` events of `agent`.
pub(crate) async fn outcome_events(
    pool: &PgPool,
    user: &str,
    agent: &str,
) -> Vec<(Option<String>, serde_json::Value)> {
    read_events(
        pool,
        user,
        "SELECT task_id, payload FROM event_log.event WHERE agent_id = $1::text \
         AND type = 'tool.outcome' AND source = 'computer-runtime' AND trust = 'system'",
        agent,
    )
    .await
}

/// Status of the execution of `decision`, read as `computer_service` scoped to `user`.
pub(crate) async fn execution_status(pool: &PgPool, user: &str, decision: &str) -> Option<String> {
    let mut tx = scoped(pool, "computer_service", user).await;
    let status = sqlx::query_scalar(
        "SELECT status FROM computer.action_execution WHERE decision_id = $1::text",
    )
    .bind(decision)
    .fetch_optional(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    status
}

#[tokio::test]
async fn an_allow_decision_executes_once_and_replays_are_answered_from_the_record() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let req = seed_decision(&e, &user, &agent, "allow", 5).await;
    e.lifecycle.execute_action(&req, &click()).await.unwrap();
    assert_eq!(
        execution_status(&e.admin, &user, &req.decision_id)
            .await
            .as_deref(),
        Some("executed")
    );
    // Asked again, even under an expired token: answered, not run, nothing appended.
    e.clock.advance(3600);
    let expired = ActionRequest {
        token_expired: true,
        ..req.clone()
    };
    match e
        .lifecycle
        .execute_action(&expired, &click())
        .await
        .unwrap()
    {
        Outcome::Replayed(summary) => {
            assert!(summary.contains("computer@1:click"));
            assert!(!summary.contains("button"));
        }
        other => panic!("a replay must not execute again: {other:?}"),
    }
    assert_eq!(
        action_events(&e.admin, &user, &agent).await,
        [("computer.action_executed".to_string(), None)]
    );
    // The executed event came with exactly one tool.outcome under the request's task, and the
    // payload names the call's shape but holds no argument value.
    let outcomes = outcome_events(&e.admin, &user, &agent).await;
    assert_eq!(outcomes.len(), 1);
    let (task, payload) = &outcomes[0];
    assert_eq!(task.as_deref(), Some(req.task_id.as_str()));
    assert_eq!(payload["taskId"], req.task_id.as_str());
    assert_eq!(payload["toolRef"], "computer@1:click");
    assert_eq!(payload["action"], "click");
    assert_eq!(payload["status"], "ok");
    assert_eq!(payload["decisionId"], req.decision_id.as_str());
    assert!(payload["callShape"]["tool"].is_string());
    assert!(payload.get("arguments").is_none());
    assert!(!payload.to_string().contains("\"1\""));
}

#[tokio::test]
async fn a_superseded_decision_is_refused_as_expired() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let superseded = seed_decision(&e, &user, &agent, "allow", 0).await;
    let mut tx = scoped(&e.admin, "policy_owner", &user).await;
    sqlx::query("UPDATE policy.policy_decision SET superseded_at = now() WHERE id = $1::text")
        .bind(&superseded.decision_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let err = e
        .lifecycle
        .execute_action(&superseded, &click())
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(err.message(), "decision_expired");
    assert_eq!(
        execution_status(&e.admin, &user, &superseded.decision_id).await,
        None
    );
}

#[tokio::test]
async fn a_claimed_decision_still_in_flight_is_used_not_expired_once_its_token_expired() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other, other_agent) = seed(&e.admin).await;
    let req = seed_decision(&e, &user, &agent, "allow", 0).await;
    let now = e.clock.now_secs();
    assert!(matches!(
        e.store.claim(&req, false, now).await.unwrap(),
        Ok(Claim::Run(_))
    ));
    let later = now + 61;
    let expired = ActionRequest {
        token_expired: true,
        ..req.clone()
    };
    assert_eq!(
        e.store.claim(&expired, false, later).await.unwrap(),
        Err(Reason::DecisionUsed)
    );
    let mut theirs = req.clone();
    theirs.user_id = other;
    theirs.agent_id = other_agent;
    assert_eq!(
        e.store.claim(&theirs, false, later).await.unwrap(),
        Err(Reason::DecisionNotFound)
    );
}

/// An action store whose `finish` holds the winner until the test lets it go: the decision stays
/// in flight (claimed, running) for as long as the test wants.
struct HeldFinish {
    inner: PgStore,
    /// Notified when the winner reaches `finish`, its input done and its claim open.
    at_finish: Arc<Notify>,
    /// Lets `finish` go on; a permit stored before the winner waits is not lost.
    go: Arc<Notify>,
}

#[async_trait]
impl ActionStore for HeldFinish {
    async fn executed(&self, req: &ActionRequest) -> Result<Option<String>, StoreError> {
        self.inner.executed(req).await
    }

    async fn decision_reason(&self, req: &ActionRequest) -> Result<Option<String>, StoreError> {
        self.inner.decision_reason(req).await
    }

    async fn claim(
        &self,
        req: &ActionRequest,
        held_by_user: bool,
        now: i64,
    ) -> Result<Result<Claim, Reason>, StoreError> {
        self.inner.claim(req, held_by_user, now).await
    }

    async fn finish(
        &self,
        req: &ActionRequest,
        claim_id: &str,
        executed: bool,
        output: Option<&AgentOutput>,
        summary: &serde_json::Value,
        now: i64,
    ) -> Result<(), StoreError> {
        self.at_finish.notify_one();
        self.go.notified().await;
        self.inner
            .finish(req, claim_id, executed, output, summary, now)
            .await
    }

    async fn release(
        &self,
        req: &ActionRequest,
        claim_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        self.inner.release(req, claim_id, now).await
    }
}

/// A lock store that reports each finished `get`. A click that only joins reads the lock once
/// (`held`), as the last store read before it claims the decision, so a report from it means that
/// call is about to claim. The call that wins the claim reads it a second time, when it brings
/// up the desktop (`resync`).
struct ReportedGets {
    inner: PgStore,
    reported: mpsc::UnboundedSender<()>,
}

#[async_trait]
impl LockStore for ReportedGets {
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<LockRow, StoreError> {
        let row = self.inner.get(user_id, agent_id).await;
        let _ = self.reported.send(());
        row
    }

    async fn transition(
        &self,
        row: &LockRow,
        next: &Next,
        now: i64,
    ) -> Result<Option<LockRow>, StoreError> {
        self.inner.transition(row, next, now).await
    }

    async fn extend(&self, row: &LockRow, expires_at: i64) -> Result<(), StoreError> {
        self.inner.extend(row, expires_at).await
    }

    async fn warn(&self, row: &LockRow, now: i64) -> Result<Option<LockRow>, StoreError> {
        self.inner.warn(row, now).await
    }

    async fn list_due(
        &self,
        now: i64,
        warn_ahead: i64,
        limit: i64,
    ) -> Result<Vec<(String, String)>, StoreError> {
        self.inner.list_due(now, warn_ahead, limit).await
    }
}

/// The winner is held in `finish` (decision claimed, running) until every other call has read
/// the lock, the last read before its claim (the winner's own two reads are drained first, so
/// each report counted afterwards is a joiner's); the single-threaded runtime then runs each of them
/// on to its wait for the winner (nothing between that read and the wait does I/O) before the
/// winner is released. So every other call must answer `Joined`: one that claimed late would be
/// `Replayed`, and fails the test.
#[tokio::test]
async fn concurrent_executions_of_one_decision_have_one_winner_and_the_others_join_it() {
    const JOINERS: usize = 5;
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let req = seed_decision(&e, &user, &agent, "allow", 0).await;
    let out = AgentOutput {
        result: b"first".to_vec(),
        content_type: "text/plain".into(),
        ..Default::default()
    };
    let desktops = Arc::new(FakeDesktopDriver::new());
    desktops.set_output(out.clone());
    let (at_finish, go) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let (reported, mut gets) = mpsc::unbounded_channel();
    let lifecycle = Arc::new(
        Lifecycle::new(
            Arc::new(e.store.clone()),
            e.driver.clone(),
            e.clock.clone(),
            IMAGE.into(),
        )
        .with_settings(Arc::new(e.store.clone()))
        .with_desktops(desktops.clone())
        .with_actions(Arc::new(HeldFinish {
            inner: e.store.clone(),
            at_finish: at_finish.clone(),
            go: go.clone(),
        }))
        .with_locks(Arc::new(ReportedGets {
            inner: e.store.clone(),
            reported,
        }))
        .with_programs(Arc::new(e.store.clone()))
        .with_vm_programs(Arc::new(e.store.clone())),
    );
    let spawn_call = || {
        let (l, r) = (lifecycle.clone(), req.clone());
        tokio::spawn(async move { l.execute_action(&r, &click()).await })
    };
    let winner = spawn_call();
    at_finish.notified().await;
    while gets.try_recv().is_ok() {}
    let joiners: Vec<_> = (0..JOINERS).map(|_| spawn_call()).collect();
    // The winner's reads were drained above: one report per joiner.
    for _ in 0..JOINERS {
        gets.recv().await.expect("lock reads are reported");
    }
    tokio::task::yield_now().await;
    assert!(!winner.is_finished(), "the winner is held in flight");
    go.notify_one();
    assert_eq!(
        winner.await.unwrap().unwrap(),
        Outcome::Executed(out.clone())
    );
    for joiner in joiners {
        assert_eq!(joiner.await.unwrap().unwrap(), Outcome::Joined(out.clone()));
    }
    assert_eq!(desktops.inputs().len(), 1, "the click ran once");
    // Only the winner is audited: joins append nothing.
    assert_eq!(
        action_events(&e.admin, &user, &agent).await,
        [("computer.action_executed".to_string(), None)]
    );
    assert_eq!(outcome_events(&e.admin, &user, &agent).await.len(), 1);
}

#[tokio::test]
async fn expired_and_unknown_requests_are_refused_and_audited() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let mut stale = seed_decision(&e, &user, &agent, "allow", 120).await;
    stale.token_expired = true;
    let mut unknown = seed_decision(&e, &user, &agent, "allow", 0).await;
    unknown.decision_id = ulid();
    for (req, reason) in [
        (&stale, "decision_expired"),
        (&unknown, "decision_not_found"),
    ] {
        let err = e.lifecycle.execute_action(req, &click()).await.unwrap_err();
        assert_eq!(err.code(), Code::FailedPrecondition);
        assert_eq!(err.message(), reason);
        assert_eq!(
            execution_status(&e.admin, &user, &req.decision_id).await,
            None
        );
    }
    let mut reasons: Vec<_> = action_events(&e.admin, &user, &agent)
        .await
        .into_iter()
        .map(|(_, r)| r.unwrap())
        .collect();
    reasons.sort();
    assert_eq!(reasons, ["decision_expired", "decision_not_found"]);
    assert_eq!(outcome_events(&e.admin, &user, &agent).await.len(), 0);
}

#[tokio::test]
async fn another_users_decision_is_invisible_and_a_user_hold_blocks_execution() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other, other_agent) = seed(&e.admin).await;
    let theirs = seed_decision(&e, &other, &other_agent, "allow", 0).await;
    let mut forged = theirs.clone();
    forged.user_id = user.clone();
    forged.agent_id = agent.clone();
    let err = e
        .lifecycle
        .execute_action(&forged, &click())
        .await
        .unwrap_err();
    assert_eq!(err.message(), "decision_not_found");
    assert_eq!(
        execution_status(&e.admin, &other, &theirs.decision_id).await,
        None
    );

    let mine = seed_decision(&e, &user, &agent, "allow", 0).await;
    e.lifecycle
        .control
        .apply(&user, &agent, Action::TakeOver, None)
        .await
        .unwrap();
    let err = e
        .lifecycle
        .execute_action(&mine, &click())
        .await
        .unwrap_err();
    assert_eq!(err.message(), "control_held_by_user");
    assert_eq!(
        execution_status(&e.admin, &user, &mine.decision_id).await,
        None
    );
    e.lifecycle
        .control
        .apply(&user, &agent, Action::HandBack, None)
        .await
        .unwrap();
    e.lifecycle.execute_action(&mine, &click()).await.unwrap();
}

#[tokio::test]
async fn the_executed_lookup_reads_only_a_finished_execution_of_the_users_own_decision() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other, other_agent) = seed(&e.admin).await;
    let req = seed_decision(&e, &user, &agent, "allow", 5).await;
    assert_eq!(e.store.executed(&req).await.unwrap(), None);
    let now = e.clock.now_secs();
    let Ok(Claim::Run(id)) = e.store.claim(&req, false, now).await.unwrap() else {
        panic!("expected a run");
    };
    // Claimed but not finished: nothing to replay yet.
    assert_eq!(e.store.executed(&req).await.unwrap(), None);
    e.store
        .finish(&req, &id, true, None, &summary(), now)
        .await
        .unwrap();
    let summary = e.store.executed(&req).await.unwrap().unwrap();
    assert!(summary.contains("computer@1:click"));
    // Another user cannot see the decision or its execution.
    let mut theirs = req.clone();
    theirs.user_id = other;
    theirs.agent_id = other_agent;
    assert_eq!(e.store.executed(&theirs).await.unwrap(), None);
    // The lookup appends nothing: only the executed event and outcome of the finish above.
    assert_eq!(
        action_events(&e.admin, &user, &agent).await,
        [("computer.action_executed".to_string(), None)]
    );
    assert_eq!(outcome_events(&e.admin, &user, &agent).await.len(), 1);
}
