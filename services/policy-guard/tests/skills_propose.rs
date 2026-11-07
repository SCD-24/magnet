//! `skills@1:propose` attended-task check through `ProposeAction` and `ProposeActions` (DB-gated
//! on `DATABASE_URL`, fake clients).
mod common;

use common::{connect, new_id, Harness, Seed};
use guard_proto::guard::v1::action_result::Result as Item;
use guard_proto::guard::v1::{ActionBatch, ActionOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::api::{propose_action, propose_actions};
use policy_guard::store::Store;

const PROPOSE: &str = "skills@1:propose";
const REASON: &str = "skill_proposal_needs_attended_task";

async fn setup() -> Option<(Seed, Harness)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("skills".into(), GrantMode::Allow));
    Some((seed, h))
}

/// Origin of the seeded task: who started it, the routine behind it, hops and delegations.
async fn set_task(
    seed: &Seed,
    requested_by: Option<&str>,
    routine: Option<&str>,
    hop: i32,
    depth: i32,
) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "UPDATE runtime.task SET requested_by = $1, routine_id = $2::text, hop = $3, \
         delegation_depth = $4 WHERE id = $5::text",
    )
    .bind(requested_by)
    .bind(routine)
    .bind(hop)
    .bind(depth)
    .bind(&seed.task)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

fn request(seed: &Seed, tool_ref: &str, unattended: bool) -> ActionRequest {
    ActionRequest {
        tool_ref: tool_ref.into(),
        destination: "internal:skills".into(),
        credential_handle: String::new(),
        arguments: br#"{"name":"x"}"#.to_vec(),
        unattended,
        ..seed.request()
    }
}

async fn single(h: &Harness, seed: &Seed, req: ActionRequest) -> ActionOutcome {
    propose_action(&h.deps, &seed.agent, req).await.unwrap()
}

async fn batched(h: &Harness, seed: &Seed, req: ActionRequest) -> ActionOutcome {
    let batch = ActionBatch { actions: vec![req] };
    let out = propose_actions(&h.deps, &seed.agent, batch).await.unwrap();
    match out.results.into_iter().next().unwrap().result.unwrap() {
        Item::Outcome(o) => o,
        Item::Error(e) => panic!("unexpected item error {}", e.message),
    }
}

fn refused(o: &ActionOutcome) -> bool {
    o.outcome() == Outcome::Block && o.reason == REASON
}

/// `(stage, reason)` of the persisted decisions of `request_id`.
async fn records(seed: &Seed, request_id: &str) -> Vec<(String, String)> {
    let mut tx = seed.tx().await;
    let rows = sqlx::query_as(
        "SELECT stage, reason FROM policy.policy_decision WHERE request_id = $1::text",
    )
    .bind(request_id)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    rows
}

#[tokio::test]
async fn a_user_started_task_is_not_refused_on_either_path() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    set_task(&seed, Some("user"), None, 0, 0).await;
    assert!(!refused(
        &single(&h, &seed, request(&seed, PROPOSE, false)).await
    ));
    assert!(!refused(
        &batched(&h, &seed, request(&seed, PROPOSE, false)).await
    ));
    seed.cleanup().await;
}

#[tokio::test]
async fn an_unattended_task_is_refused_on_either_path() {
    let routine = new_id();
    let cases = [
        ("routine", Some("user"), Some(routine.as_str()), 0, 0),
        ("scheduler", Some("scheduler"), None, 0, 0),
        (
            "agent",
            Some("agent:01ARZ3NDEKTSV4RRFFQ69G5FAV"),
            None,
            0,
            0,
        ),
        ("delegated", Some("user"), None, 1, 1),
    ];
    for (name, by, routine, hop, depth) in cases {
        let Some((seed, h)) = setup().await else {
            return;
        };
        set_task(&seed, by, routine, hop, depth).await;
        for batch in [false, true] {
            let req = request(&seed, PROPOSE, false);
            let id = req.request_id.clone();
            let out = if batch {
                batched(&h, &seed, req).await
            } else {
                single(&h, &seed, req).await
            };
            assert!(refused(&out), "{name} batch={batch}: {out:?}");
            assert_ne!(out.decision_id, "", "{name} batch={batch}");
            let expected = vec![("hard_rules".to_string(), REASON.to_string())];
            assert_eq!(records(&seed, &id).await, expected, "{name} batch={batch}");
        }
        assert_eq!(h.dispatches(), 0);
        seed.cleanup().await;
    }
}

#[tokio::test]
async fn a_proposal_marked_unattended_is_refused_even_in_a_user_task() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    set_task(&seed, Some("user"), None, 0, 0).await;
    assert!(refused(
        &single(&h, &seed, request(&seed, PROPOSE, true)).await
    ));
    assert!(refused(
        &batched(&h, &seed, request(&seed, PROPOSE, true)).await
    ));
    seed.cleanup().await;
}

#[tokio::test]
async fn other_tools_are_untouched_in_an_unattended_task() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    set_task(&seed, Some("scheduler"), Some(&new_id()), 1, 1).await;
    for tool_ref in ["skills@1:read", "mail@1:send"] {
        let req = request(&seed, tool_ref, true);
        assert!(
            !refused(&single(&h, &seed, req.clone()).await),
            "{tool_ref}"
        );
        assert!(!refused(&batched(&h, &seed, req).await), "{tool_ref}");
    }
    seed.cleanup().await;
}
