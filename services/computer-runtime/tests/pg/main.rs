//! `PgStore` against a real database (skipped without `DATABASE_URL`, which CI sets): row-level
//! security, optimistic concurrency and the one-event-per-state-change rule.
//!
//! One test binary on purpose: tests that sweep every VM exclude the others through a static
//! lock (`common::pg::sweeping_all_vms`), which only works within one process.
#[path = "../common/mod.rs"]
mod common;

mod action_release;
mod actions;
mod control;
mod desktop;
mod home_disk;
mod keep_awake;
mod packages;
mod program_clear;
mod program_epoch;
mod programs;
mod scratch_clear;
mod settings;
mod vm;
mod vm_program;
mod wake;
