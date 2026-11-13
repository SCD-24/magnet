//! Approval lifecycle integration tests (DB-gated on `DATABASE_URL`, fake clients).
#![allow(clippy::result_large_err)]
mod common;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{
    ActionKind, ActionRequest, GrantMode, ListAgentApprovalsRequest, ListAgentApprovalsResponse,
    Outcome,
};
use policy_guard::api::{list_agent_approvals, propose_action};
use policy_guard::store::Store;

async fn setup() -> Option<(Seed, Harness)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Approve;
    Some((seed, h))
}

async fn ask(h: &Harness, seed: &Seed) -> (ActionRequest, String) {
    let req = seed.request();
    let out = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    (req, out.approval_id)
}

async fn outcome_of(h: &Harness, seed: &Seed, req: &ActionRequest) -> Outcome {
    propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap()
        .outcome()
}

#[tokio::test]
async fn ask_creates_pending_approval_and_event() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, approval_id) = ask(&h, &seed).await;
    assert_ne!(approval_id, "");
    let mut tx = seed.tx().await;
    let (status, future, rid): (String, bool, String) = sqlx::query_as(
        "SELECT status, expires_at > now(), request_id::text FROM policy.approval \
         WHERE id = $1::text",
    )
    .bind(&approval_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(status, "pending");
    assert!(future);
    assert_eq!(rid, req.request_id);
    let (events,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM event_log.event WHERE type = 'approval.requested' \
         AND task_id = $1::text",
    )
    .bind(&seed.task)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(events, 1);
    tx.rollback().await.unwrap();
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn retry_follows_approval_state() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, _) = ask(&h, &seed).await;
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Ask);
    seed.set_approval_status(&req.request_id, "denied").await;
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Deny);
    seed.set_approval_status(&req.request_id, "expired").await;
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Expired);

    let (req2, _) = ask(&h, &seed).await;
    seed.expire_approval(&req2.request_id).await;
    assert_eq!(outcome_of(&h, &seed, &req2).await, Outcome::Expired);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn approved_retry_dispatches_once_and_consumes() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, approval_id) = ask(&h, &seed).await;
    seed.set_approval_status(&req.request_id, "approved").await;
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    let mut tx = seed.tx().await;
    let (status,): (String,) =
        sqlx::query_as("SELECT status FROM policy.approval WHERE id = $1::text")
            .bind(&approval_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(status, "consumed");
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn concurrent_approved_retries_dispatch_once() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, _) = ask(&h, &seed).await;
    seed.set_approval_status(&req.request_id, "approved").await;
    let (a, b) = tokio::join!(
        propose_action(&h.deps, &seed.agent, req.clone()),
        propose_action(&h.deps, &seed.agent, req.clone())
    );
    assert_eq!(a.unwrap().outcome(), Outcome::Allow);
    assert_eq!(b.unwrap().outcome(), Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn approved_retry_after_new_deny_rule_blocks() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, _) = ask(&h, &seed).await;
    seed.set_approval_status(&req.request_id, "approved").await;
    seed.add_deny_rule().await;
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Block);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

async fn count(seed: &Seed, sql: &'static str, bind: &str) -> i64 {
    let mut tx = seed.tx().await;
    let (n,): (i64,) = sqlx::query_as(sql)
        .bind(bind)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    n
}

#[tokio::test]
async fn approved_retry_with_failing_judge_is_allowed_and_consumed() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, approval_id) = ask(&h, &seed).await;
    seed.set_approval_status(&req.request_id, "approved").await;
    h.judge
        .down
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    let mut tx = seed.tx().await;
    let (status,): (String,) =
        sqlx::query_as("SELECT status FROM policy.approval WHERE id = $1::text")
            .bind(&approval_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(status, "consumed");
    seed.cleanup().await;
}

#[tokio::test]
async fn expired_approved_approval_is_not_consumed_or_dispatched() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, approval_id) = ask(&h, &seed).await;
    seed.set_approval_status(&req.request_id, "approved").await;
    seed.expire_approval(&req.request_id).await;
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Expired);
    let mut tx = seed.tx().await;
    assert!(
        !policy_guard::store::consume_approval(&mut tx, &approval_id)
            .await
            .unwrap()
    );
    tx.rollback().await.unwrap();
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn concurrent_first_time_asks_create_one_approval() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let req = seed.request();
    let (a, b) = tokio::join!(
        propose_action(&h.deps, &seed.agent, req.clone()),
        propose_action(&h.deps, &seed.agent, req.clone())
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!((a.outcome(), b.outcome()), (Outcome::Ask, Outcome::Ask));
    assert_ne!(a.approval_id, "");
    assert_eq!(a.approval_id, b.approval_id);
    let sql = "SELECT count(*) FROM policy.approval WHERE request_id = $1::text";
    assert_eq!(count(&seed, sql, &req.request_id).await, 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn unsupported_kind_is_blocked() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let mut req = seed.request();
    req.kind = ActionKind::Handoff as i32;
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.stage, "kind");
    assert_eq!(out.reason, "kind_not_supported");
    seed.cleanup().await;
}

#[tokio::test]
async fn message_with_non_agent_destination_is_blocked_by_hard_rules() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let mut req = seed.request();
    req.kind = ActionKind::Message as i32;
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.stage, "hard_rules");
    assert_eq!(out.reason, "destination_invalid");
    seed.cleanup().await;
}

#[tokio::test]
async fn registry_outage_is_unavailable() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    *h.principals.outage.lock().unwrap() = true;
    let err = propose_action(&h.deps, &seed.agent, seed.request())
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::Unavailable);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn get_approval_is_tenant_scoped() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (_, approval_id) = ask(&h, &seed).await;
    let store = &h.deps.store;
    let mine = store.get_approval(&seed.user, &approval_id).await.unwrap();
    assert_eq!(mine.unwrap().status, "pending");
    let other = store.get_approval(&"0".repeat(26), &approval_id).await;
    assert!(other.unwrap().is_none());
    seed.cleanup().await;
}

#[tokio::test]
async fn decide_is_single_shot_and_respects_expiry() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (_, first) = ask(&h, &seed).await;
    let mut tx = h.deps.store.begin(&seed.user).await.unwrap();
    assert!(
        policy_guard::store::decide_approval(&mut tx, &first, true, &seed.user)
            .await
            .unwrap()
    );
    assert!(
        !policy_guard::store::decide_approval(&mut tx, &first, false, &seed.user)
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    let (req, second) = ask(&h, &seed).await;
    seed.expire_approval(&req.request_id).await;
    let mut tx = h.deps.store.begin(&seed.user).await.unwrap();
    assert!(
        !policy_guard::store::decide_approval(&mut tx, &second, true, &seed.user)
            .await
            .unwrap()
    );
    assert!(policy_guard::store::mark_expired(&mut tx, &second)
        .await
        .unwrap());
    assert!(!policy_guard::store::mark_expired(&mut tx, &second)
        .await
        .unwrap());
    tx.commit().await.unwrap();
    seed.cleanup().await;
}

async fn list_page(
    h: &Harness,
    seed: &Seed,
    (status, token, size): (&str, &str, i32),
) -> Result<ListAgentApprovalsResponse, tonic::Status> {
    h.users.link("sub-owner", &seed.user);
    list_agent_approvals(
        &h.deps,
        ListAgentApprovalsRequest {
            agent_id: seed.agent.clone(),
            status: status.into(),
            page_token: token.into(),
            page_size: size,
            user_oidc_token: "sub-owner".into(),
        },
    )
    .await
}

fn ids(page: &ListAgentApprovalsResponse) -> Vec<String> {
    page.approvals.iter().map(|a| a.id.clone()).collect()
}

#[tokio::test]
async fn list_agent_approvals_returns_only_the_agents_rows() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (_, mine) = ask(&h, &seed).await;
    let sibling = seed.sibling().await;
    let (_, theirs) = ask(&h, &sibling).await;
    let page = list_page(&h, &seed, ("", "", 0)).await.unwrap();
    assert_eq!(ids(&page), vec![mine]);
    assert_eq!(page.next_page_token, "");
    let a = &page.approvals[0];
    assert_eq!(a.agent_id, seed.agent);
    assert_eq!(a.task_id, seed.task);
    assert_eq!(a.tool_ref, common::TOOL_REF);
    assert_eq!(a.destination, "https://api.example.com/v1/send");
    assert_eq!(a.status, "pending");
    assert_eq!(a.risk_class, "write_reversible");
    assert_eq!(a.action_hash.len(), 64);
    assert!(a.arguments_json.contains("a@b.c"));
    assert!(a.expires_at.is_some());
    assert!(a.decided_at.is_none());
    let other = list_page(&h, &sibling, ("", "", 0)).await.unwrap();
    assert_eq!(ids(&other), vec![theirs]);
    seed.cleanup().await;
}

#[tokio::test]
async fn list_agent_approvals_filters_by_status() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (_, pending) = ask(&h, &seed).await;
    let (req, denied) = ask(&h, &seed).await;
    seed.set_approval_status(&req.request_id, "denied").await;
    let mut both = vec![pending.clone(), denied.clone()];
    both.sort();
    let all = list_page(&h, &seed, ("", "", 0)).await.unwrap();
    assert_eq!(ids(&all), both);
    let only = list_page(&h, &seed, ("denied", "", 0)).await.unwrap();
    assert_eq!(ids(&only), vec![denied]);
    let only = list_page(&h, &seed, ("pending", "", 0)).await.unwrap();
    assert_eq!(ids(&only), vec![pending]);
    let none = list_page(&h, &seed, ("consumed", "", 0)).await.unwrap();
    assert_eq!(ids(&none), Vec::<String>::new());
    seed.cleanup().await;
}

#[tokio::test]
async fn list_agent_approvals_paginates_without_gaps_or_duplicates() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let mut expected = Vec::new();
    for _ in 0..5 {
        expected.push(ask(&h, &seed).await.1);
    }
    expected.sort();
    let mut listed = Vec::new();
    let mut token = String::new();
    let mut pages = 0;
    loop {
        let page = list_page(&h, &seed, ("", &token, 2)).await.unwrap();
        assert!(page.approvals.len() <= 2);
        listed.extend(ids(&page));
        pages += 1;
        if page.next_page_token.is_empty() {
            break;
        }
        token = page.next_page_token;
    }
    assert_eq!(pages, 3);
    assert_eq!(listed, expected);
    seed.cleanup().await;
}

#[tokio::test]
async fn list_agent_approvals_never_returns_another_tenants_rows() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let _ = ask(&h, &seed).await;
    let stranger = Seed::new(seed.pool.clone()).await;
    h.users.link("sub-stranger", &stranger.user);
    let page = list_agent_approvals(
        &h.deps,
        ListAgentApprovalsRequest {
            agent_id: seed.agent.clone(),
            user_oidc_token: "sub-stranger".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(ids(&page), Vec::<String>::new());
    stranger.cleanup().await;
    seed.cleanup().await;
}

#[tokio::test]
async fn list_agent_approvals_rejects_bad_input_and_tokens() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let code = |r: Result<ListAgentApprovalsResponse, tonic::Status>| r.unwrap_err().code();
    let bad_agent = list_agent_approvals(
        &h.deps,
        ListAgentApprovalsRequest {
            agent_id: "nope".into(),
            user_oidc_token: "sub-owner".into(),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(code(bad_agent), tonic::Code::InvalidArgument);
    for args in [("bogus", "", 0), ("", "not-a-ulid", 0), ("", "", -1)] {
        assert_eq!(
            code(list_page(&h, &seed, args).await),
            tonic::Code::InvalidArgument
        );
    }
    let bad_token = list_agent_approvals(
        &h.deps,
        ListAgentApprovalsRequest {
            agent_id: seed.agent.clone(),
            user_oidc_token: "bad".into(),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(code(bad_token), tonic::Code::Unauthenticated);
    seed.cleanup().await;
}

#[tokio::test]
async fn rule_from_approval_is_idempotent() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (_, approval_id) = ask(&h, &seed).await;
    let conditions = serde_json::json!({"tool_ref": "mail@1:send"});
    let mut ids = Vec::new();
    for rule_id in [common::new_id(), common::new_id()] {
        let rule = policy_guard::store::NewRule {
            id: &rule_id,
            user_id: &seed.user,
            agent_id: &seed.agent,
            conditions: &conditions,
            approval_id: &approval_id,
        };
        let mut tx = h.deps.store.begin(&seed.user).await.unwrap();
        ids.push(
            policy_guard::store::insert_rule_from_approval(&mut tx, &rule)
                .await
                .unwrap(),
        );
        tx.commit().await.unwrap();
    }
    assert_eq!(ids[0], ids[1]);
    seed.cleanup().await;
}

#[tokio::test]
async fn distinct_always_allow_approvals_share_one_rule() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let conditions = serde_json::json!({"tool_ref": "mail@1:send"});
    let mut ids = Vec::new();
    for _ in 0..2 {
        let (_, approval_id) = ask(&h, &seed).await;
        let rule_id = common::new_id();
        let rule = policy_guard::store::NewRule {
            id: &rule_id,
            user_id: &seed.user,
            agent_id: &seed.agent,
            conditions: &conditions,
            approval_id: &approval_id,
        };
        let mut tx = h.deps.store.begin(&seed.user).await.unwrap();
        ids.push(
            policy_guard::store::insert_rule_from_approval(&mut tx, &rule)
                .await
                .unwrap(),
        );
        tx.commit().await.unwrap();
    }
    assert_eq!(ids[0], ids[1]);
    let sql = "SELECT count(*) FROM policy.policy_rule WHERE scope = 'agent' \
               AND scope_ref = $1::text AND conditions = '{\"tool_ref\": \"mail@1:send\"}'::jsonb \
               AND mode = 'allow' AND always_ask = false AND expires_at IS NULL";
    assert_eq!(count(&seed, sql, &seed.agent).await, 1);
    seed.cleanup().await;
}
