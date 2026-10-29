//! A RUNNING or PAUSED VM whose guest identity is due for renewal is reset (a cold boot that
//! keeps the VM and its volume) the next time it is ensured, before it is used.

use crate::common::{shared, Fixture, AGENT, USER};
use computer_runtime::driver::Observe;
use computer_runtime::machine::VmState;

use crate::{ops, states};

#[tokio::test]
async fn a_running_or_paused_vm_due_for_renewal_is_reset_on_its_next_ensure() {
    for paused in [false, true] {
        let f = Fixture::strict();
        let first = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        let volume = f.driver.observe(&first.spec()).await.unwrap().volume_id;
        if paused {
            f.lifecycle.sleep(&shared(USER)).await.unwrap();
        }
        if paused {
            let row = f.lifecycle.status(&shared(USER)).await.unwrap();
            assert_eq!(row.state, VmState::Paused, "ensured below while paused");
        } else {
            f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        }
        assert!(!ops(&f).contains(&"reset"), "nothing due yet");

        f.driver.set_renewal_due(&first.id);
        let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(
            (row.id.as_str(), row.state),
            (first.id.as_str(), VmState::Running)
        );
        assert_eq!(row.pending, None);
        assert_eq!(f.driver.count("reset"), 1);
        assert_eq!(
            f.driver.observe(&row.spec()).await.unwrap().volume_id,
            volume
        );
        let tail: Vec<_> = states(&f).into_iter().rev().take(2).collect();
        assert_eq!(
            tail[0],
            (Some(VmState::Starting), VmState::Running, "started".into())
        );
        assert_eq!(tail[1].2, "reset");

        f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(f.driver.count("reset"), 1, "renewed once");
    }
}

#[tokio::test]
async fn a_desktop_on_a_vm_due_for_renewal_comes_up_after_a_reset() {
    let f = Fixture::strict();
    let vm = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.driver.set_renewal_due(&vm.id);
    f.lifecycle
        .ensure_desktop(&shared(USER), AGENT)
        .await
        .unwrap();
    assert_eq!(f.driver.count("reset"), 1);
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    assert_eq!((row.state, row.pending), (VmState::Running, None));
}

#[tokio::test(start_paused = true)]
async fn a_renewal_judged_before_another_reset_does_not_reset_again() {
    let f = Fixture::strict();
    let vm = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let judged_due = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_renewal_due(&vm.id);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(f.driver.count("reset"), 1);

    let row = f
        .lifecycle
        .reset_unless_moved(&shared(USER), Some(judged_due.version))
        .await
        .unwrap();
    assert_eq!(
        (row.id.as_str(), row.state),
        (vm.id.as_str(), VmState::Running)
    );
    assert_eq!(f.driver.count("reset"), 1, "the stale judgement is dropped");
}
