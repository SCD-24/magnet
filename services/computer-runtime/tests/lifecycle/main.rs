//! Lifecycle behaviour over in-memory fakes: ensure/sleep/reset, failures, concurrency.
#[path = "../common/mod.rs"]
mod common;

mod delete;
mod erase;
mod erasure_create;
mod fresh_root;
mod home_disk;
mod identity;
mod image;
mod image_quiet;
mod image_running;
mod inflight;
mod keep_awake_actions;
mod keep_awake_hold;
mod keep_awake_renew;
mod keep_awake_store;
mod lease;
mod post_restore;
mod program_rows;
mod programs;
mod ready;
mod renewal;
mod replay;
mod reset;
mod restart;
mod restart_shared;
mod restore_fell_back;
mod shared_computer;
mod shutdown;
mod size;
mod vm_program_rows;
mod wake_actions;
mod wake_metrics;
mod wake_sleep;
mod wake_store;
mod wake_sweep;

use common::{Fixture, TimedFixture};
use computer_runtime::clock::Clock;
use computer_runtime::driver::FakeDriver;
use computer_runtime::machine::VmState;
use computer_runtime::memory::MemStore;
use computer_runtime::store::{VmOp, VmRow};
use tonic::Code;

/// Driver operations in completion order.
fn ops(f: &Fixture) -> Vec<&'static str> {
    driver_ops(&f.driver)
}

fn driver_ops(driver: &FakeDriver) -> Vec<&'static str> {
    driver.calls().into_iter().map(|c| c.op).collect()
}

/// The lease length of the fixtures (the default `VM_CLAIM_TIMEOUT_SECS`).
const LEASE: u64 = 300;

/// The shortest accepted lease (`MIN_VM_CLAIM_TIMEOUT_SECS`): a margin of 3 s, renewals every 4 s.
const SHORT_LEASE: i64 = computer_runtime::config::MIN_VM_CLAIM_TIMEOUT_SECS;

fn row_of(store: &MemStore) -> VmRow {
    store.rows().remove(0)
}

fn reasons_of(store: &MemStore) -> Vec<String> {
    store.events().into_iter().map(|e| e.reason).collect()
}

/// Asserts the VM holds a claim that is live now.
fn assert_claim_live(f: &TimedFixture, op: VmOp) {
    let row = row_of(&f.store);
    let p = row.pending.expect("claim held");
    assert_eq!(p.op, op);
    assert!(p.live(f.clock.now_secs()), "claim expired: {p:?}");
}

fn assert_busy(err: &tonic::Status) {
    assert_eq!((err.code(), err.message()), (Code::Unavailable, "vm_busy"));
}

fn states(f: &Fixture) -> Vec<(Option<VmState>, VmState, String)> {
    f.store
        .events()
        .into_iter()
        .map(|e| (e.from, e.to, e.reason))
        .collect()
}
