//! `Lifecycle::execute_action`: the runtime re-checks the Policy Guard decision itself, so a
//! forged, stale, replayed or mismatched request executes nothing (fake VM + desktop drivers,
//! in-memory stores).
#[path = "../common/mod.rs"]
mod common;

mod failures;
mod hold;
mod home;
mod jobs;
mod placement;
mod refusals;
mod replay;
mod root;

use std::sync::Arc;

use common::actions::{
    args, decision, env, refusal, request, run, run_outcome, DECISION, OTHER_USER, TOOL,
};
use common::{isolated, shared, Fixture, AGENT, USER};
use computer_runtime::clock::Clock;
use computer_runtime::control::{Action, ControlState};
use computer_runtime::execute::{
    input_of, ActionRequest, ActionStore, Claim, Decision, Outcome, Reason, EVENT_EXECUTED,
};
use computer_runtime::memory::{Write, WriteFault};
use computer_runtime::settings::Change;
use tonic::Code;
