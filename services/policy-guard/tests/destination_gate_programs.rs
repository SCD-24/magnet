//! The computer tool's program actions name no host, so the destination gate has nothing to rule on:
//! each mode answers them alike, through the public handlers (DB-gated on `DATABASE_URL`).
//! The VM gate stays off in this fixture, so a tainted reversible computer write asks.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;

use common::gate::Fixture;
use common::{set_control_lock, Seed};
use guard_proto::guard::v1::{ActionRequest, GrantMode, Outcome};
use policy_guard::config::GateMode;

/// A program action of `seed`'s task as the catalogue classes it, on `internal:computer`.
fn program_call(
    f: &Fixture,
    seed: &Seed,
    action: &str,
    risk: &str,
    tainted: bool,
) -> ActionRequest {
    f.h.risk.read.store(risk == "read", Ordering::SeqCst);
    let irreversible = risk == "irreversible";
    f.h.risk.irreversible.store(irreversible, Ordering::SeqCst);
    let mut req = seed.computer_request();
    req.tool_ref = format!("computer@1:{action}");
    req.destination = "internal:computer".into();
    req.arguments = br#"{"name":"web"}"#.to_vec();
    req.credential_handle = String::new();
    if tainted {
        req.taint = vec!["web".into()];
    }
    req
}

async fn program_fixture(mode: GateMode) -> Option<Fixture> {
    let f = Fixture::new(mode).await?;
    let computer = ("computer".to_string(), GrantMode::Allow);
    f.h.principals.extra_grants.lock().unwrap().push(computer);
    f.h.risk.computer_internal.store(true, Ordering::SeqCst);
    Some(f)
}

#[tokio::test]
async fn the_gate_modes_leave_the_program_actions_alone() {
    let cases = [
        (
            "list_programs",
            "read",
            false,
            Outcome::Allow,
            "grant",
            "computer_read",
        ),
        (
            "program_logs",
            "read",
            false,
            Outcome::Allow,
            "grant",
            "computer_read",
        ),
        (
            "stop_program",
            "reversible",
            true,
            Outcome::Ask,
            "taint",
            "tainted_input",
        ),
        (
            "start_program",
            "irreversible",
            false,
            Outcome::Allow,
            "grant",
            "grant_allow",
        ),
        (
            "start_program",
            "irreversible",
            true,
            Outcome::Ask,
            "taint",
            "tainted_input",
        ),
    ];
    for mode in [GateMode::Off, GateMode::Shadow, GateMode::Enforce] {
        let Some(f) = program_fixture(mode).await else {
            return;
        };
        for (action, risk, tainted, outcome, stage, reason) in cases {
            // A task per case: an Enforce read ALLOW raises its task's taint floor.
            let task = f.seed.sibling().await;
            let out = f
                .propose(program_call(&f, &task, action, risk, tainted))
                .await;
            let got = (out.outcome(), out.stage.as_str(), out.reason.as_str());
            assert_eq!(got, (outcome, stage, reason), "{mode:?} {action}");
        }
        set_control_lock(&f.seed, "user").await;
        let held = f
            .propose(program_call(
                &f,
                &f.seed,
                "stop_program",
                "reversible",
                false,
            ))
            .await;
        assert_eq!(held.reason, "computer_write", "{mode:?} during a hold");
        f.seed.cleanup().await;
    }
}
