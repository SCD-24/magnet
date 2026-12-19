//! Erasing a user's computers: every VM of the user, isolated and shared, in every state, goes
//! through the normal destroy; the cold tier down deletes nothing; a retry finishes; no other
//! user's VM is touched.

use crate::common::{isolated, shared, Fixture, AGENT, T0, USER};
use computer_runtime::lifecycle::{ErasedComputers, ERASURE_NOT_RUNNING};
use computer_runtime::machine::{DeleteReason, VmState};
use computer_runtime::store::{Pending, VmDeleted, VmOp, VmRow, VmStore};
use tonic::Code;

const AGENT_B: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB3";
const AGENT_C: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB4";
const AGENT_D: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB5";
const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB6";
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB7";

/// A fixture whose store knows the agents of `USER` and of `OTHER_USER`.
fn fixture() -> Fixture {
    let f = Fixture::strict();
    for agent in [AGENT, AGENT_B, AGENT_C, AGENT_D] {
        f.store.add_agent(USER, agent);
    }
    f.store.add_agent(OTHER_USER, OTHER_AGENT);
    f
}

/// `USER`'s erasure request starts running. Done after the VMs exist: a running erasure refuses
/// creating one.
fn start_erasure(f: &Fixture) {
    f.store.set_erasure_running(USER, true);
}

/// Every state a VM can sleep in: the shared VM RUNNING, then one isolated VM each PAUSED,
/// HIBERNATED, ARCHIVED and FAILED. Returns the ids.
async fn every_state(f: &Fixture) -> Vec<String> {
    let lc = &f.lifecycle;
    let running = lc.ensure_running(&shared(USER)).await.unwrap();
    let mut ids = vec![running.id];
    for (agent, upto) in [
        (AGENT, VmState::Paused),
        (AGENT_B, VmState::Hibernated),
        (AGENT_C, VmState::Archived),
    ] {
        let key = isolated(USER, agent);
        lc.ensure_running(&key).await.unwrap();
        let mut row = lc.sleep(&key).await.unwrap();
        for (state, edge) in [
            (
                VmState::Hibernated,
                computer_runtime::machine::Transition::Hibernate,
            ),
            (
                VmState::Archived,
                computer_runtime::machine::Transition::Archive,
            ),
        ] {
            if row.state == upto {
                break;
            }
            row = lc.advance(&row, edge).await.unwrap();
            assert_eq!(row.state, state);
        }
        assert_eq!(row.state, upto);
        ids.push(row.id);
    }
    let key = isolated(USER, AGENT_D);
    let row = lc.ensure_running(&key).await.unwrap();
    let failed = f
        .store
        .transition(&row, VmState::Failed, "vmm_lost", T0, false, None)
        .await
        .unwrap()
        .unwrap();
    ids.push(failed.id);
    start_erasure(f);
    ids
}

/// The ids of `user`'s rows, sorted.
fn ids_of(f: &Fixture, user: &str) -> Vec<String> {
    let mut ids: Vec<String> = f
        .store
        .rows()
        .into_iter()
        .filter(|r| r.user_id == user)
        .map(|r| r.id)
        .collect();
    ids.sort();
    ids
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

/// Ids the driver was asked to destroy, sorted.
fn destroyed_ids(f: &Fixture) -> Vec<String> {
    sorted(
        f.driver
            .calls()
            .into_iter()
            .filter(|c| c.op == "destroy")
            .map(|c| c.vm_id)
            .collect(),
    )
}

fn row_of_user(f: &Fixture, user: &str) -> Vec<VmRow> {
    f.store
        .rows()
        .into_iter()
        .filter(|r| r.user_id == user)
        .collect()
}

#[tokio::test]
async fn erases_the_shared_and_every_isolated_vm_in_every_state() {
    let f = fixture();
    let ids = every_state(&f).await;
    assert_eq!(ids.len(), 5);
    let before = f.driver.count("destroy");

    let erased = f.lifecycle.erase_user_computers(USER).await.unwrap();

    assert_eq!(
        erased,
        ErasedComputers {
            destroyed: 5,
            remaining: 0
        }
    );
    assert_eq!(f.driver.count("destroy") - before, 5);
    assert_eq!(destroyed_ids(&f), sorted(ids.clone()));
    assert_eq!(f.store.rows(), vec![]);
    let mut events = f.store.deleted_events();
    events.sort_by(|a, b| a.vm_id.cmp(&b.vm_id));
    assert_eq!(events.len(), 5);
    assert!(events
        .iter()
        .all(|e: &VmDeleted| e.reason == DeleteReason::AccountErased && e.user_id == USER));
    assert_eq!(
        events.iter().map(|e| e.vm_id.clone()).collect::<Vec<_>>(),
        sorted(ids)
    );
}

#[tokio::test]
async fn a_user_with_no_vm_has_nothing_to_erase() {
    let f = fixture();
    start_erasure(&f);
    let erased = f.lifecycle.erase_user_computers(USER).await.unwrap();
    assert_eq!(
        erased,
        ErasedComputers {
            destroyed: 0,
            remaining: 0
        }
    );
    assert_eq!(f.driver.count("destroy"), 0);
    assert_eq!(f.store.deleted_events(), vec![]);
}

#[tokio::test]
async fn running_it_twice_destroys_each_vm_once() {
    let f = fixture();
    every_state(&f).await;

    let first = f.lifecycle.erase_user_computers(USER).await.unwrap();
    let second = f.lifecycle.erase_user_computers(USER).await.unwrap();

    assert_eq!((first.destroyed, first.remaining), (5, 0));
    assert_eq!((second.destroyed, second.remaining), (0, 0));
    assert_eq!(f.driver.count("destroy"), 5);
    assert_eq!(f.store.deleted_events().len(), 5);
}

/// The negative test of the tenant bound: erasing `USER` destroys, deletes and records nothing of
/// `OTHER_USER`, whose rows and driver state stay as they were.
#[tokio::test]
async fn erasing_one_user_leaves_every_vm_of_another_user() {
    let f = fixture();
    every_state(&f).await;
    let other_shared = f
        .lifecycle
        .ensure_running(&shared(OTHER_USER))
        .await
        .unwrap();
    let other_own = f
        .lifecycle
        .ensure_running(&isolated(OTHER_USER, OTHER_AGENT))
        .await
        .unwrap();
    // Both users have a running erasure request, so this proves the user id is the only selector,
    // not that the other user was refused.
    f.store.set_erasure_running(OTHER_USER, true);
    let other_before = row_of_user(&f, OTHER_USER);
    let other_ids = sorted(vec![other_shared.id.clone(), other_own.id.clone()]);

    let erased = f.lifecycle.erase_user_computers(USER).await.unwrap();

    assert_eq!((erased.destroyed, erased.remaining), (5, 0));
    assert_eq!(row_of_user(&f, USER), vec![]);
    assert_eq!(row_of_user(&f, OTHER_USER), other_before);
    assert_eq!(ids_of(&f, OTHER_USER), other_ids);
    for id in &other_ids {
        assert!(
            !destroyed_ids(&f).contains(id),
            "the driver was asked to destroy another user's vm"
        );
    }
    assert!(f
        .store
        .deleted_events()
        .iter()
        .all(|e| e.user_id == USER && !other_ids.contains(&e.vm_id)));

    // And the other way round: erasing the other user leaves nothing of USER's (already gone) and
    // takes exactly the other user's two.
    let erased = f.lifecycle.erase_user_computers(OTHER_USER).await.unwrap();
    assert_eq!((erased.destroyed, erased.remaining), (2, 0));
    assert_eq!(f.store.rows(), vec![]);
}

#[tokio::test]
async fn an_unavailable_cold_tier_deletes_nothing_and_a_retry_finishes() {
    let f = fixture();
    let ids = every_state(&f).await;
    let rows_before = f.store.rows();
    let destroys_before = f.driver.count("destroy");
    f.driver.fail_cold_tier_on("destroy");

    let err = f.lifecycle.erase_user_computers(USER).await.unwrap_err();

    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "cold_tier_unavailable")
    );
    // It stops at the first VM: the destroy checks the tier before it removes anything.
    assert_eq!(f.driver.count("destroy") - destroys_before, 1);
    assert_eq!(f.store.deleted_events(), vec![]);
    let mut rows_after = f.store.rows();
    let mut rows_before = rows_before;
    rows_before.sort_by(|a, b| a.id.cmp(&b.id));
    rows_after.sort_by(|a, b| a.id.cmp(&b.id));
    assert_eq!(rows_after.len(), 5);
    assert!(
        rows_after.iter().all(|r| r.pending.is_none()),
        "claims released"
    );
    for (b, a) in rows_before.iter().zip(&rows_after) {
        assert_eq!((&b.id, b.state), (&a.id, a.state));
    }

    f.driver.succeed_on("destroy");
    let erased = f.lifecycle.erase_user_computers(USER).await.unwrap();
    assert_eq!((erased.destroyed, erased.remaining), (5, 0));
    assert_eq!(f.store.rows(), vec![]);
    assert_eq!(f.store.deleted_events().len(), ids.len());
}

#[tokio::test]
async fn a_failed_destroy_leaves_the_vm_counted_and_a_retry_takes_it() {
    let f = fixture();
    every_state(&f).await;
    f.driver.fail_on("destroy");

    let erased = f.lifecycle.erase_user_computers(USER).await.unwrap();

    assert_eq!((erased.destroyed, erased.remaining), (0, 5));
    assert_eq!(f.store.deleted_events(), vec![]);
    assert!(f.store.rows().iter().all(|r| r.pending.is_none()));

    f.driver.succeed_on("destroy");
    let erased = f.lifecycle.erase_user_computers(USER).await.unwrap();
    assert_eq!((erased.destroyed, erased.remaining), (5, 0));
}

#[tokio::test]
async fn a_vm_held_by_a_live_claim_stays_counted_and_the_others_go() {
    let f = fixture();
    let ids = every_state(&f).await;
    let rows = f.store.rows();
    let held = rows.iter().find(|r| r.id == ids[0]).unwrap();
    let claim = Pending {
        op: VmOp::Wake,
        until: T0 + 10_000,
    };
    f.store.claim(held, Some(claim)).await.unwrap().unwrap();
    let before = f.driver.count("destroy");

    let erased = f.lifecycle.erase_user_computers(USER).await.unwrap();

    assert_eq!((erased.destroyed, erased.remaining), (4, 1));
    assert_eq!(f.driver.count("destroy") - before, 4);
    assert!(!destroyed_ids(&f).contains(&ids[0]));
    let left = f.store.rows();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].id, ids[0]);
}

#[tokio::test]
async fn a_user_with_no_running_erasure_request_is_refused_and_nothing_is_destroyed() {
    let f = fixture();
    let ids = every_state(&f).await;
    let destroys_before = f.driver.count("destroy");
    let rows_before = f.store.rows();

    // No request at all, and a request that is only another user's.
    f.store.set_erasure_running(USER, false);
    for _ in 0..2 {
        let err = f.lifecycle.erase_user_computers(USER).await.unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::FailedPrecondition, ERASURE_NOT_RUNNING)
        );
    }

    assert_eq!(f.driver.count("destroy"), destroys_before);
    assert_eq!(f.store.rows(), rows_before);
    assert_eq!(f.store.deleted_events(), vec![]);

    // Once the worker's request runs, the same call erases.
    f.store.set_erasure_running(USER, true);
    let erased = f.lifecycle.erase_user_computers(USER).await.unwrap();
    assert_eq!((erased.destroyed, erased.remaining), (ids.len(), 0));
}

#[tokio::test]
async fn another_users_running_request_is_no_proof_for_this_user() {
    let f = fixture();
    every_state(&f).await;
    f.store.set_erasure_running(USER, false);
    f.store.set_erasure_running(OTHER_USER, true);

    let err = f.lifecycle.erase_user_computers(USER).await.unwrap_err();

    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(f.store.rows().len(), 5);
}
