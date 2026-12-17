//! A guest restored from its snapshot gets the daemon's post-restore hook (`post_restore`) once
//! its daemon answers, instead of a plain clock set; every other bring-up keeps `set_clock`. An
//! older daemon, or a hook that fails, falls back to `set_clock`, and nothing of it fails the
//! bring-up.

use std::io;
use std::sync::{Arc, Mutex};

use crate::common::actions::{timed_env, Env};
use crate::common::{shared, TimedFixture, USER};
use crate::row_of;
use computer_runtime::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS as LEASE;
use computer_runtime::desktop::GuestIdentity;
use computer_runtime::machine::{Transition, VmState};

/// A timed env whose shared VM ran, then slept `sleeps` times (3 also archives it).
async fn asleep(sleeps: usize) -> Env<TimedFixture> {
    let e = timed_env(LEASE);
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    for _ in 0..sleeps.min(2) {
        e.lifecycle.sleep(&shared(USER)).await.unwrap();
    }
    if sleeps > 2 {
        let row = e.lifecycle.status(&shared(USER)).await.unwrap();
        e.lifecycle
            .advance(&row, Transition::Archive)
            .await
            .unwrap();
    }
    e
}

/// The clock calls after the first `before`, as (op, VM id, how many times its daemon answered).
fn clock_ops_since(e: &Env<TimedFixture>, before: usize) -> Vec<(&'static str, String, usize)> {
    let calls = e.desktops.clock_calls().into_iter().skip(before);
    calls.map(|c| (c.op, c.vm_id, c.readies)).collect()
}

/// Wakes the VM of `e` and returns the clock calls the wake made.
async fn wake(e: &Env<TimedFixture>) -> Vec<(&'static str, String, usize)> {
    let before = e.desktops.clock_calls().len();
    let row = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
    clock_ops_since(e, before)
}

#[tokio::test(start_paused = true)]
async fn a_restored_guest_gets_the_hook_once_after_its_daemon_answers() {
    for (sleeps, driver_op) in [(2, "restore"), (3, "restore_archived")] {
        let e = asleep(sleeps).await;
        let vm = row_of(&e.f.store).id;
        let readies = e.desktops.clock_calls().last().unwrap().readies;
        let ops = wake(&e).await;
        assert_eq!(e.f.driver.count(driver_op), 1, "{driver_op}");
        assert_eq!(ops, [("post_restore", vm, readies + 1)], "{driver_op}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_start_reset_resume_or_cold_booted_restore_sets_the_clock_only() {
    let e = timed_env(LEASE);
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let ops: Vec<_> = clock_ops_since(&e, 0).into_iter().map(|c| c.0).collect();
    assert_eq!(ops, ["set_clock"], "start");
    e.lifecycle.reset(&shared(USER)).await.unwrap();
    let ops: Vec<_> = clock_ops_since(&e, 1).into_iter().map(|c| c.0).collect();
    assert_eq!(ops, ["set_clock"], "reset");

    let e = asleep(1).await;
    let ops: Vec<_> = wake(&e).await.into_iter().map(|c| c.0).collect();
    assert_eq!(ops, ["set_clock"], "resume");

    // A snapshot whose identity is due is cold-booted by the driver: a new guest, no hook.
    let e = asleep(2).await;
    e.f.driver.set_renewal_due(&row_of(&e.f.store).id);
    let ops: Vec<_> = wake(&e).await.into_iter().map(|c| c.0).collect();
    assert_eq!(e.f.driver.count("restore"), 1);
    assert_eq!(ops, ["set_clock"], "cold-booted restore");
}

/// An older daemon without the hook, or a hook that fails, still gets its clock set, and the VM
/// settles RUNNING.
#[tokio::test(start_paused = true)]
async fn an_old_or_failing_hook_falls_back_to_set_clock() {
    for failing in ["post_restore_unsupported", "post_restore"] {
        let e = asleep(2).await;
        e.desktops.fail_on(failing);
        let ops: Vec<_> = wake(&e).await.into_iter().map(|c| c.0).collect();
        assert_eq!(ops, ["post_restore", "set_clock"], "{failing}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_hook_and_clock_that_both_fail_do_not_fail_the_bring_up() {
    let e = asleep(2).await;
    e.desktops.fail_on("post_restore");
    e.desktops.fail_on("set_clock");
    let ops: Vec<_> = wake(&e).await.into_iter().map(|c| c.0).collect();
    assert_eq!(ops, ["post_restore", "set_clock"]);
}

/// Collects what a test subscriber writes.
#[derive(Clone, Default)]
struct Lines(Arc<Mutex<Vec<u8>>>);

impl io::Write for Lines {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Lines {
    fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }
}

/// A restored guest whose leaf the daemon reports expired or expiring is logged with
/// `error_kind=identity_due` and the VM id; the bring-up still settles RUNNING.
#[tokio::test(start_paused = true)]
async fn an_expired_or_expiring_identity_is_reported() {
    for identity in [
        GuestIdentity::Expired,
        GuestIdentity::Expiring,
        GuestIdentity::Valid,
    ] {
        let e = asleep(2).await;
        let vm = row_of(&e.f.store).id;
        e.desktops.set_guest_identity(identity);
        let lines = Lines::default();
        let sub = tracing_subscriber::fmt()
            .with_writer({
                let lines = lines.clone();
                move || lines.clone()
            })
            .with_ansi(false)
            .finish();
        let guard = tracing::subscriber::set_default(sub);
        let ops = wake(&e).await;
        drop(guard);
        assert_eq!(ops.len(), 1, "{identity:?}");
        let text = lines.text();
        let due = text
            .lines()
            .filter(|l| l.contains("identity_due") && l.contains(&vm))
            .count();
        assert_eq!(due, usize::from(identity.due()), "{identity:?}: {text}");
    }
}
