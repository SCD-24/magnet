//! The allowlist and bundle changes that lift the destination gate for every agent need a fresh
//! step-up, like skip-all. A refusal writes nothing; taking access back and one-agent entries stay
//! free.
#![allow(clippy::result_large_err)]
mod common;

use common::gate::{Fixture, STEP_UP_TOKEN, TOKEN};
use policy_guard::config::GateMode;
use tonic::{Code, Status};

fn assert_step_up_required(err: &Status) {
    assert_eq!(
        (err.code(), err.message()),
        (Code::FailedPrecondition, "step_up_required")
    );
}

#[tokio::test]
async fn an_all_agent_entry_needs_a_step_up_and_a_one_agent_entry_does_not() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let err = f.allow_as(TOKEN, "", "a.example.com").await.unwrap_err();
    assert_step_up_required(&err);
    assert_eq!(f.allowed().await.len(), 0);
    assert_eq!(f.events_of("policy.destination_allow_added").await.len(), 0);
    let agent = f.seed.agent.clone();
    let own = f.allow_as(TOKEN, &agent, "b.example.com").await.unwrap();
    assert_eq!(own.agent_id, agent);
    let all = f
        .allow_as(STEP_UP_TOKEN, "", "a.example.com")
        .await
        .unwrap();
    assert_eq!(all.agent_id, "");
    assert_eq!(f.allowed().await.len(), 2);
    f.disallow(&all.id).await.unwrap();
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_all_agent_entry_is_refused_before_the_host_is_looked_at() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let err = f.allow_as(TOKEN, "", "*.example.com").await.unwrap_err();
    assert_step_up_required(&err);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn turning_a_bundle_on_needs_a_step_up_and_off_and_adding_one_do_not() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let bundle = f.add_bundle("Docs", &["c.example.com"]).await.unwrap();
    assert!(!bundle.allowed);
    let err = f
        .set_bundle_allowed_as(TOKEN, &bundle.id, true)
        .await
        .unwrap_err();
    assert_step_up_required(&err);
    assert_eq!(f.allowed().await.len(), 0);
    assert_eq!(
        f.events_of("policy.destination_bundle_allowed").await.len(),
        0
    );
    assert!(!f.bundles().await[0].allowed);
    let on = f.set_bundle_allowed(&bundle.id, true).await.unwrap();
    assert!(on.allowed);
    assert_eq!(f.allowed().await.len(), 1);
    let err = f
        .set_bundle_allowed_as(TOKEN, &bundle.id, true)
        .await
        .unwrap_err();
    assert_step_up_required(&err);
    let off = f
        .set_bundle_allowed_as(TOKEN, &bundle.id, false)
        .await
        .unwrap();
    assert!(!off.allowed);
    assert_eq!(f.allowed().await.len(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn editing_an_allowed_bundle_to_add_a_host_needs_a_step_up() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let bundle = f.add_bundle("Docs", &["c.example.com"]).await.unwrap();
    f.set_bundle_allowed(&bundle.id, true).await.unwrap();
    let both = ["c.example.com", "d.example.com"];
    let err = f
        .edit_bundle_as(TOKEN, &bundle.id, "Sites", &both)
        .await
        .unwrap_err();
    assert_step_up_required(&err);
    let after = f.bundles().await;
    assert_eq!((after[0].name.as_str(), after[0].hosts.len()), ("Docs", 1));
    assert_eq!(f.allowed().await.len(), 1);
    assert_eq!(
        f.events_of("policy.destination_bundle_edited").await.len(),
        0
    );
    // Renaming adds nothing to the allowlist: free.
    f.edit_bundle_as(TOKEN, &bundle.id, "Renamed", &["c.example.com"])
        .await
        .unwrap();
    // With a step-up the new host is written.
    f.edit_bundle(&bundle.id, "Sites", &both).await.unwrap();
    assert_eq!(f.allowed().await.len(), 2);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn editing_a_bundle_that_is_off_is_free_even_when_it_adds_a_host() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let bundle = f.add_bundle("Docs", &["c.example.com"]).await.unwrap();
    let both = ["c.example.com", "d.example.com"];
    let edited = f
        .edit_bundle_as(TOKEN, &bundle.id, "Sites", &both)
        .await
        .unwrap();
    assert_eq!(edited.hosts.len(), 2);
    assert!(!edited.allowed);
    assert_eq!(f.allowed().await.len(), 0);
    f.seed.cleanup().await;
}
