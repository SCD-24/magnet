//! Control locks against Postgres: versioning, tenancy and expiry.

use computer_runtime::control::{Action, ControlError, ControlState, IDLE_SECS};
use sqlx::postgres::PgPool;

use crate::common::pg::{env, read_events, seed, sweeping_all_vms, vms_undisturbed};

/// Payloads of the `computer.control_changed` state changes of `agent`, in version order.
async fn control_events(pool: &PgPool, user: &str, agent: &str) -> Vec<serde_json::Value> {
    let rows: Vec<(serde_json::Value,)> = read_events(
        pool,
        user,
        "SELECT payload FROM event_log.event WHERE type = 'computer.control_changed' \
         AND agent_id = $1::text AND payload->>'reason' <> 'idle_warning' \
         ORDER BY (payload->>'version')::int",
        agent,
    )
    .await;
    rows.into_iter().map(|r| r.0).collect()
}

#[tokio::test]
async fn control_lock_changes_are_versioned_and_append_one_event_each() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let c = &e.lifecycle.control;
    assert_eq!(c.get(&user, &agent).await.unwrap().version, 0);
    let held = c
        .apply(&user, &agent, Action::TakeOver, Some(0))
        .await
        .unwrap();
    assert_eq!((held.state, held.version), (ControlState::User, 1));
    let stale = c
        .apply(&user, &agent, Action::HandBack, Some(0))
        .await
        .unwrap_err();
    assert!(matches!(stale, ControlError::Conflict(cur) if cur.version == 1));
    let back = c
        .apply(&user, &agent, Action::HandBack, Some(1))
        .await
        .unwrap();
    assert_eq!(
        (back.state, back.version, back.expires_at),
        (ControlState::Agent, 2, None)
    );
    let ev = control_events(&e.admin, &user, &agent).await;
    let shape: Vec<(String, String, i64)> = ev
        .iter()
        .map(|p| {
            (
                p["to"].as_str().unwrap().into(),
                p["reason"].as_str().unwrap().into(),
                p["version"].as_i64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        shape,
        vec![
            ("user".to_string(), "take_over".to_string(), 1),
            ("agent".to_string(), "hand_back".to_string(), 2)
        ]
    );
    assert_eq!(ev[0]["holder"], user.as_str());
    assert_eq!(ev[1]["holder"], agent.as_str());
}

#[tokio::test]
async fn concurrent_take_overs_with_one_expected_version_have_one_winner() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let handles: Vec<_> = (0..6)
        .map(|_| {
            let l = e.lifecycle.clone();
            let (u, a) = (user.clone(), agent.clone());
            tokio::spawn(async move { l.control.apply(&u, &a, Action::TakeOver, Some(0)).await })
        })
        .collect();
    let mut results = Vec::new();
    for h in handles {
        results.push(h.await.unwrap());
    }
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert!(results
        .iter()
        .filter_map(|r| r.as_ref().err())
        .all(|e| matches!(e, ControlError::Conflict(_))));
    assert_eq!(control_events(&e.admin, &user, &agent).await.len(), 1);
}

#[tokio::test]
async fn control_lock_is_tenant_isolated_and_needs_an_owned_agent() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other, _) = seed(&e.admin).await;
    let c = &e.lifecycle.control;
    // Another tenant cannot lock this agent...
    let err = c
        .apply(&other, &agent, Action::TakeOver, None)
        .await
        .unwrap_err();
    assert_eq!(err, ControlError::AgentNotOwned);
    // ...nor see its lock once the owner holds it.
    c.apply(&user, &agent, Action::TakeOver, None)
        .await
        .unwrap();
    let seen = c.get(&other, &agent).await.unwrap();
    assert_eq!((seen.state, seen.version), (ControlState::Agent, 0));
}

#[tokio::test]
async fn expired_locks_return_to_the_agent_and_user_holds_are_warned_first() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let c = &e.lifecycle.control;
    c.apply(&user, &agent, Action::TakeOver, None)
        .await
        .unwrap();
    e.clock.advance(IDLE_SECS - 30);
    c.tick().await;
    let warned: Vec<(i64,)> = read_events(
        &e.admin,
        &user,
        "SELECT count(*) FROM event_log.event WHERE type = 'computer.control_changed' \
         AND agent_id = $1::text AND payload->>'reason' = 'idle_warning'",
        &agent,
    )
    .await;
    assert_eq!(warned[0].0, 1);
    assert_eq!(
        c.get(&user, &agent).await.unwrap().state,
        ControlState::User
    );
    e.clock.advance(30);
    c.tick().await;
    let row = c.get(&user, &agent).await.unwrap();
    assert_eq!((row.state, row.version), (ControlState::Agent, 2));
    let ev = control_events(&e.admin, &user, &agent).await;
    assert_eq!(ev.last().unwrap()["reason"], "idle_timeout");
}
