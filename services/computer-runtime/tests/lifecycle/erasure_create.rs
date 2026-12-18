//! A VM is not created for a user whose account erasure is running (it would outlive the purge),
//! the check fails closed, and neither a wake nor another user is affected.

use crate::common::{isolated, shared, Fixture, AGENT, USER};
use computer_runtime::lifecycle::ERASURE_RUNNING;
use computer_runtime::machine::VmState;
use tonic::Code;

const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB6";
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB7";

fn fixture() -> Fixture {
    let f = Fixture::strict();
    f.store.add_agent(OTHER_USER, OTHER_AGENT);
    f
}

#[tokio::test]
async fn a_running_erasure_refuses_creating_a_shared_or_isolated_vm_and_no_row_appears() {
    let f = fixture();
    f.store.set_erasure_running(USER, true);

    for key in [shared(USER), isolated(USER, AGENT)] {
        let err = f.lifecycle.ensure_running(&key).await.unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::FailedPrecondition, ERASURE_RUNNING)
        );
    }

    assert_eq!(f.store.rows(), vec![]);
    assert_eq!(f.driver.count("start"), 0);
    assert_eq!(f.driver.count("create"), 0);
}

#[tokio::test]
async fn no_running_erasure_creates_the_vm() {
    let f = fixture();

    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();

    assert_eq!(row.state, VmState::Running);
    assert_eq!(f.store.rows().len(), 1);
}

#[tokio::test]
async fn a_failed_erasure_read_refuses_creating_and_no_row_appears() {
    let f = fixture();
    f.store.fail_erasure_reads(true);

    let err = f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();

    assert_ne!(err.code(), Code::Ok);
    assert_ne!(err.message(), ERASURE_RUNNING);
    assert_eq!(f.store.rows(), vec![]);
    assert_eq!(f.driver.count("start"), 0);

    // Once the read works again, the same call creates.
    f.store.fail_erasure_reads(false);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(f.store.rows().len(), 1);
}

#[tokio::test]
async fn an_existing_vm_still_wakes_during_a_running_erasure_so_the_erase_can_claim_it() {
    let f = fixture();
    let key = isolated(USER, AGENT);
    f.lifecycle.ensure_running(&key).await.unwrap();
    let asleep = f.lifecycle.sleep(&key).await.unwrap();
    assert_eq!(asleep.state, VmState::Paused);
    f.store.set_erasure_running(USER, true);
    // A failing read is also harmless here: a wake never reads the erasure state.
    f.store.fail_erasure_reads(true);

    let woken = f.lifecycle.ensure_running(&key).await.unwrap();

    assert_eq!(woken.id, asleep.id);
    assert_eq!(woken.state, VmState::Running);
    assert_eq!(f.store.rows().len(), 1);
}

#[tokio::test]
async fn another_users_running_erasure_does_not_refuse_this_user() {
    let f = fixture();
    f.store.set_erasure_running(OTHER_USER, true);

    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let err = f
        .lifecycle
        .ensure_running(&isolated(OTHER_USER, OTHER_AGENT))
        .await
        .unwrap_err();

    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(f.store.rows().len(), 1);
    assert_eq!(f.store.rows()[0].user_id, USER);
}
