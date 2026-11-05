//! The allowlist and bundle RPCs: exact hosts only, the user's own rows, an audit row per change,
//! and a bundle takes effect through the allowlist rows it writes.
#![allow(clippy::result_large_err)]
mod common;

use common::gate::{Fixture, CONNECTOR_HOST, TOKEN};
use common::new_id;
use guard_proto::guard::v1::EgressDecision;
use policy_guard::config::GateMode;
use serde_json::json;
use tonic::{Code, Status};

fn assert_status(err: &Status, code: Code, message: &str) {
    assert_eq!((err.code(), err.message()), (code, message));
}

fn hosts_of(f: &[guard_proto::guard::v1::DestinationAllow]) -> Vec<&str> {
    f.iter().map(|e| e.host.as_str()).collect()
}

#[tokio::test]
async fn an_entry_is_normalized_listed_audited_and_removed() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let added = f.allow("", "API.Example.com.").await.unwrap();
    assert_eq!(added.host, CONNECTOR_HOST);
    assert_eq!(added.agent_id, "");
    assert_eq!(added.source, "user");
    assert!(f.egress_allowed(CONNECTOR_HOST).await);
    let again = f.allow("", CONNECTOR_HOST).await.unwrap();
    assert_eq!(again.id, added.id);
    assert_eq!(hosts_of(&f.allowed().await), [CONNECTOR_HOST]);
    f.disallow(&added.id).await.unwrap();
    assert_eq!(f.allowed().await.len(), 0);
    assert!(!f.egress_allowed(CONNECTOR_HOST).await);
    let events = f.events_of("policy.destination_allow_added").await;
    assert_eq!(events.len(), 1, "a repeat is no change: {events:?}");
    assert_eq!(events[0].2["host"], CONNECTOR_HOST);
    assert_eq!(events[0].2["changed_by"], f.seed.user.as_str());
    let removed = f.events_of("policy.destination_allow_removed").await;
    assert_eq!(removed[0].2["host"], CONNECTOR_HOST);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_wildcard_or_junk_host_is_refused_and_writes_nothing() {
    let Some(f) = Fixture::new(GateMode::Off).await else {
        return;
    };
    for host in [
        "*.amazonaws.com",
        "",
        "https://a.example.com/",
        "a b.com",
        "a\0.com",
    ] {
        let err = f.allow("", host).await.unwrap_err();
        assert_status(&err, Code::InvalidArgument, "host_not_exact");
        let err = f
            .add_bundle("b", &["ok.example.com", host])
            .await
            .unwrap_err();
        assert_status(&err, Code::InvalidArgument, "host_not_exact");
    }
    assert_eq!(f.allowed().await.len(), 0);
    assert_eq!(f.bundles().await.len(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_agent_entry_needs_an_owned_agent_and_reaches_only_that_agent() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let foreign = new_id();
    let not_owned = &f.h.principals.not_owned;
    not_owned.lock().unwrap().insert(foreign.clone());
    let err = f.allow(&foreign, CONNECTOR_HOST).await.unwrap_err();
    assert_status(&err, Code::NotFound, "agent_not_found");
    let err = f.allow("not-a-ulid", CONNECTOR_HOST).await.unwrap_err();
    assert_status(&err, Code::InvalidArgument, "agent_id_must_be_ulid");
    let sibling = f.seed.sibling().await.agent;
    let added = f.allow(&sibling, CONNECTOR_HOST).await.unwrap();
    assert_eq!(added.agent_id, sibling);
    assert!(!f.egress_allowed(CONNECTOR_HOST).await);
    f.seed.cleanup().await;
}

async fn assert_cannot_change(other: &Fixture, entry: &str, bundle: &str) {
    let err = other.disallow(entry).await.unwrap_err();
    assert_status(&err, Code::NotFound, "entry_not_found");
    let hosts = ["b.example.com"];
    let edit = other.edit_bundle(bundle, "x", &hosts).await.unwrap_err();
    let allow = other.set_bundle_allowed(bundle, true).await.unwrap_err();
    let remove = other.remove_bundle(bundle).await.unwrap_err();
    for err in [edit, allow, remove] {
        assert_status(&err, Code::NotFound, "bundle_not_found");
    }
}

#[tokio::test]
async fn another_users_rows_are_invisible_and_cannot_be_changed() {
    let Some(f) = Fixture::new(GateMode::Off).await else {
        return;
    };
    let entry = f.allow("", CONNECTOR_HOST).await.unwrap();
    let bundle = f.add_bundle("Mine", &[CONNECTOR_HOST]).await.unwrap();
    let other = Fixture::new(GateMode::Off).await.unwrap();
    assert_eq!(other.allowed().await.len(), 0);
    assert_eq!(other.bundles().await.len(), 0);
    assert_cannot_change(&other, &entry.id, &bundle.id).await;
    assert_eq!(f.allowed().await.len(), 1);
    assert_eq!(f.bundles().await[0].name, "Mine");
    f.seed.cleanup().await;
    other.seed.cleanup().await;
}

#[tokio::test]
async fn a_bad_id_is_refused_before_any_query() {
    let Some(f) = Fixture::new(GateMode::Off).await else {
        return;
    };
    let err = f.disallow("not-a-uuid\0").await.unwrap_err();
    assert_status(&err, Code::InvalidArgument, "id_must_be_uuid");
    let err = f.remove_bundle("x").await.unwrap_err();
    assert_status(&err, Code::InvalidArgument, "id_must_be_uuid");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn no_bundle_is_shipped_and_a_new_one_allows_nothing() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    assert_eq!(f.bundles().await.len(), 0);
    let hosts = ["B.example.com.", "a.example.com", "a.example.com"];
    let bundle = f.add_bundle("  Docs  ", &hosts).await.unwrap();
    assert_eq!(bundle.name, "Docs");
    assert_eq!(bundle.hosts, ["a.example.com", "b.example.com"]);
    assert!(!bundle.allowed);
    assert!(!f.egress_allowed("a.example.com").await);
    let err = f.add_bundle("Docs", &["c.example.com"]).await.unwrap_err();
    assert_status(&err, Code::AlreadyExists, "bundle_name_taken");
    let err = f.add_bundle("   ", &["c.example.com"]).await.unwrap_err();
    assert_status(&err, Code::InvalidArgument, "bundle_name_invalid");
    let err = f.add_bundle("Empty", &[]).await.unwrap_err();
    assert_status(&err, Code::InvalidArgument, "bundle_hosts_invalid");
    assert_eq!(
        f.events_of("policy.destination_bundle_added").await.len(),
        1
    );
    f.seed.cleanup().await;
}

#[tokio::test]
async fn allowing_a_bundle_writes_rows_and_off_takes_back_only_its_own() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let mine = f.allow("", "a.example.com").await.unwrap();
    let hosts = ["a.example.com", "b.example.com"];
    let bundle = f.add_bundle("Docs", &hosts).await.unwrap();
    assert!(
        f.set_bundle_allowed(&bundle.id, true)
            .await
            .unwrap()
            .allowed
    );
    assert!(f.egress_allowed("b.example.com").await);
    let rows = f.allowed().await;
    assert_eq!(hosts_of(&rows), hosts);
    assert_eq!(rows[0].id, mine.id);
    assert_eq!(rows[1].source, format!("bundle:{}", bundle.id));
    let off = f.set_bundle_allowed(&bundle.id, false).await.unwrap();
    assert!(!off.allowed);
    assert_eq!(hosts_of(&f.allowed().await), ["a.example.com"]);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_shared_host_stays_while_any_allowed_bundle_holds_it_in_either_order() {
    let shared = "x.example.com";
    for first_off in [0, 1] {
        let Some(f) = Fixture::new(GateMode::Enforce).await else {
            return;
        };
        let a = f.add_bundle("A", &[shared, "a.example.com"]).await.unwrap();
        let b = f.add_bundle("B", &[shared]).await.unwrap();
        f.set_bundle_allowed(&a.id, true).await.unwrap();
        let on = f.set_bundle_allowed(&b.id, true).await.unwrap();
        assert!(on.allowed, "a bundle whose only host is shared shows on");
        assert_eq!(hosts_of(&f.allowed().await), ["a.example.com", shared]);
        let (off, other) = if first_off == 0 { (&a, &b) } else { (&b, &a) };
        f.set_bundle_allowed(&off.id, false).await.unwrap();
        assert!(f.egress_allowed(shared).await);
        let bundles = f.bundles().await;
        let still = bundles.iter().find(|r| r.id == other.id).unwrap();
        assert!(still.allowed);
        f.set_bundle_allowed(&other.id, false).await.unwrap();
        assert!(!f.egress_allowed(shared).await);
        assert_eq!(f.allowed().await.len(), 0);
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn a_shared_host_stays_when_a_bundle_holding_it_is_edited_or_removed() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let shared = "x.example.com";
    let a = f.add_bundle("A", &[shared]).await.unwrap();
    let b = f.add_bundle("B", &[shared]).await.unwrap();
    let c = f.add_bundle("C", &[shared]).await.unwrap();
    for id in [&a.id, &b.id, &c.id] {
        f.set_bundle_allowed(id, true).await.unwrap();
    }
    f.edit_bundle(&a.id, "A", &["y.example.com"]).await.unwrap();
    assert!(f.egress_allowed(shared).await);
    f.remove_bundle(&b.id).await.unwrap();
    assert!(f.egress_allowed(shared).await);
    f.set_bundle_allowed(&c.id, false).await.unwrap();
    assert!(!f.egress_allowed(shared).await);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_hand_added_entry_outlives_a_bundle_in_either_order() {
    let shared = "x.example.com";
    for hand_first in [false, true] {
        let Some(f) = Fixture::new(GateMode::Enforce).await else {
            return;
        };
        let bundle = f.add_bundle("A", &[shared]).await.unwrap();
        if hand_first {
            f.allow("", shared).await.unwrap();
        }
        f.set_bundle_allowed(&bundle.id, true).await.unwrap();
        let entry = f.allow("", shared).await.unwrap();
        assert_eq!(entry.source, "user");
        assert_eq!(f.allowed().await.len(), 1, "one row per host in the list");
        f.set_bundle_allowed(&bundle.id, false).await.unwrap();
        assert!(f.egress_allowed(shared).await);
        assert_eq!(f.allowed().await[0].id, entry.id);
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn removing_an_entry_revokes_the_host_from_every_source_at_once() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let shared = "x.example.com";
    let a = f.add_bundle("A", &[shared]).await.unwrap();
    let b = f.add_bundle("B", &[shared, "y.example.com"]).await.unwrap();
    f.set_bundle_allowed(&a.id, true).await.unwrap();
    f.set_bundle_allowed(&b.id, true).await.unwrap();
    let entry = f.allow("", shared).await.unwrap();
    assert!(f.egress_allowed(shared).await);
    f.disallow(&entry.id).await.unwrap();
    assert_eq!(
        f.egress_decision(shared).await,
        EgressDecision::ApprovalRequired
    );
    assert_eq!(hosts_of(&f.allowed().await), ["y.example.com"]);
    let removed = f.events_of("policy.destination_allow_removed").await;
    assert_eq!(removed.len(), 1, "one Remove is one event: {removed:?}");
    let mut sources = vec![
        "user".to_string(),
        format!("bundle:{}", a.id),
        format!("bundle:{}", b.id),
    ];
    sources.sort();
    assert_eq!(removed[0].2["sources"], json!(sources));
    f.seed.cleanup().await;
}

#[tokio::test]
async fn removing_a_row_shown_for_a_bundle_takes_the_hand_entry_too() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let shared = "x.example.com";
    let bundle = f.add_bundle("A", &[shared]).await.unwrap();
    f.set_bundle_allowed(&bundle.id, true).await.unwrap();
    let shown = f.allowed().await[0].id.clone();
    f.allow("", shared).await.unwrap();
    f.disallow(&shown).await.unwrap();
    assert!(!f.egress_allowed(shared).await);
    assert_eq!(f.allowed().await.len(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn removing_an_entry_keeps_to_its_scope() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let shared = "x.example.com";
    let sibling = f.seed.sibling().await.agent;
    let one = f.allow(&sibling, shared).await.unwrap();
    let all = f.allow("", shared).await.unwrap();
    f.disallow(&all.id).await.unwrap();
    assert!(!f.egress_allowed(shared).await);
    let left = f.allowed().await;
    assert_eq!((left.len(), left[0].id.as_str()), (1, one.id.as_str()));
    let all = f.allow("", shared).await.unwrap();
    f.disallow(&one.id).await.unwrap();
    assert!(f.egress_allowed(shared).await);
    let left = f.allowed().await;
    assert_eq!((left.len(), left[0].id.as_str()), (1, all.id.as_str()));
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_bundle_tells_the_truth_after_a_remove() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let single = f.add_bundle("One", &["x.example.com"]).await.unwrap();
    f.set_bundle_allowed(&single.id, true).await.unwrap();
    let entry = f.allowed().await[0].id.clone();
    f.disallow(&entry).await.unwrap();
    let bundles = f.bundles().await;
    assert!(
        !bundles[0].allowed,
        "its only host is gone, so it reads off"
    );
    assert_eq!(bundles[0].hosts, ["x.example.com"]);
    let on = f.set_bundle_allowed(&single.id, true).await.unwrap();
    assert!(on.allowed, "turning it on again allows the host again");
    assert!(f.egress_allowed("x.example.com").await);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn editing_an_allowed_bundle_does_not_bring_back_a_removed_host() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let hosts = ["a.example.com", "b.example.com"];
    let bundle = f.add_bundle("Docs", &hosts).await.unwrap();
    f.set_bundle_allowed(&bundle.id, true).await.unwrap();
    let revoked = f.allowed().await[0].id.clone();
    f.disallow(&revoked).await.unwrap();
    let grown = ["a.example.com", "b.example.com", "c.example.com"];
    let edited = f.edit_bundle(&bundle.id, "Sites", &grown).await.unwrap();
    assert!(edited.allowed);
    assert!(!f.egress_allowed("a.example.com").await);
    assert!(f.egress_allowed("b.example.com").await);
    assert!(f.egress_allowed("c.example.com").await);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn removing_a_bundle_takes_back_only_its_rows() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.allow("", "a.example.com").await.unwrap();
    let hosts = ["a.example.com", "b.example.com"];
    let bundle = f.add_bundle("Docs", &hosts).await.unwrap();
    f.set_bundle_allowed(&bundle.id, true).await.unwrap();
    f.remove_bundle(&bundle.id).await.unwrap();
    assert_eq!(hosts_of(&f.allowed().await), ["a.example.com"]);
    assert_eq!(f.bundles().await.len(), 0);
    let removed = f.events_of("policy.destination_bundle_removed").await;
    assert_eq!(removed.len(), 1);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn editing_a_bundle_that_is_not_allowed_writes_no_rows() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let bundle = f.add_bundle("Docs", &["a.example.com"]).await.unwrap();
    let edited = f.edit_bundle(&bundle.id, "Docs", &["c.example.com"]).await;
    assert_eq!(edited.unwrap().hosts, ["c.example.com"]);
    assert_eq!(f.allowed().await.len(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn editing_an_allowed_bundle_moves_its_rows() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let bundle = f.add_bundle("Docs", &["c.example.com"]).await.unwrap();
    f.set_bundle_allowed(&bundle.id, true).await.unwrap();
    let hosts = ["c.example.com", "d.example.com"];
    let moved = f.edit_bundle(&bundle.id, "Sites", &hosts).await.unwrap();
    assert_eq!(moved.name, "Sites");
    assert!(moved.allowed);
    assert_eq!(hosts_of(&f.allowed().await), hosts);
    let last = ["e.example.com"];
    f.edit_bundle(&bundle.id, "Sites", &last).await.unwrap();
    assert_eq!(hosts_of(&f.allowed().await), last);
    let events = f.events_of("policy.destination_bundle_edited").await;
    assert_eq!(events.len(), 2);
    assert_eq!(events[1].2["changed_by"], f.seed.user.as_str());
    f.seed.cleanup().await;
}

#[tokio::test]
async fn the_read_says_the_guards_mode() {
    for (mode, want) in [
        (GateMode::Off, "off"),
        (GateMode::Shadow, "shadow"),
        (GateMode::Enforce, "enforce"),
    ] {
        let Some(f) = Fixture::new(mode).await else {
            return;
        };
        assert_eq!(f.switches(TOKEN).await.unwrap().gate_mode, want);
        f.seed.cleanup().await;
    }
}
