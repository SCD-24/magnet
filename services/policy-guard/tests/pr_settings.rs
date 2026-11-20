//! `GetPrApproval` and `SetPrApproval` through the public handlers, the RPC's caller check over
//! mTLS, and the `pr_approval` stage following a stored choice (DB-gated on `DATABASE_URL`, except
//! the caller check; the registry, the executor and the judge are fakes).
#![allow(clippy::result_large_err)]
mod common;

use std::sync::Arc;

use common::dev::{
    envelope, RecordingExec, BASE_PROBE, BRANCH, BRANCH_PROBE, COMMIT_A, OWNER, REPO, REPO_KEY,
};
use common::gate::{Fixture, STEP_UP_TOKEN, TOKEN};
use common::{lazy_store, new_id, Harness, Seed};
use guard_proto::guard::v1::policy_guard_client::PolicyGuardClient;
use guard_proto::guard::v1::{
    ActionRequest, GetPrApprovalRequest, GrantMode, Outcome, PrApproval, PrChoice, RefUpdate,
    SetPrApprovalRequest,
};
use policy_guard::api::{get_pr_approval, set_pr_approval, Guard};
use policy_guard::config::GateMode;
use serde_json::json;
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Endpoint, Server};
use tonic::{Code, Status};

const OPEN_TOOL: &str = "mcp_code_open";
const BASE_1: &str = "cccccccccccccccccccccccccccccccccccccccc";

const ASK: i32 = PrChoice::Ask as i32;
const AUTO: i32 = PrChoice::Auto as i32;
const UNSET: i32 = PrChoice::Unspecified as i32;

/// A request under `TOKEN` that sets nothing; tests fill in what they change.
fn req(token: &str) -> SetPrApprovalRequest {
    SetPrApprovalRequest {
        user_oidc_token: token.into(),
        ..Default::default()
    }
}

fn open(token: &str, choice: PrChoice) -> SetPrApprovalRequest {
    SetPrApprovalRequest {
        open_pr: Some(choice as i32),
        ..req(token)
    }
}

fn merge(token: &str, choice: PrChoice) -> SetPrApprovalRequest {
    SetPrApprovalRequest {
        merge_pr: Some(choice as i32),
        ..req(token)
    }
}

fn answer(open_pr: i32, merge_pr: i32) -> PrApproval {
    PrApproval { open_pr, merge_pr }
}

async fn get(f: &Fixture, token: &str) -> Result<PrApproval, Status> {
    let req = GetPrApprovalRequest {
        user_oidc_token: token.into(),
    };
    get_pr_approval(&f.h.deps, req).await
}

async fn set(f: &Fixture, req: SetPrApprovalRequest) -> Result<PrApproval, Status> {
    set_pr_approval(&f.h.deps, req).await
}

async fn fixture() -> Option<Fixture> {
    Fixture::new(GateMode::Off).await
}

fn assert_refused(err: &Status, code: Code, message: &str) {
    assert_eq!((err.code(), err.message()), (code, message), "{err:?}");
}

#[tokio::test]
async fn a_user_without_a_row_has_both_choices_unset() {
    let Some(f) = fixture().await else {
        return;
    };
    assert_eq!(get(&f, TOKEN).await.unwrap(), answer(UNSET, UNSET));
    assert_eq!(f.seed.pr_setting_row().await, None);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_set_is_stored_answered_and_read_back() {
    let Some(f) = fixture().await else {
        return;
    };
    let both = SetPrApprovalRequest {
        merge_pr: Some(ASK),
        ..open(STEP_UP_TOKEN, PrChoice::Auto)
    };
    assert_eq!(set(&f, both.clone()).await.unwrap(), answer(AUTO, ASK));
    assert_eq!(get(&f, TOKEN).await.unwrap(), answer(AUTO, ASK));
    let row = f.seed.pr_setting_row().await;
    assert_eq!(row, Some((Some("auto".into()), Some("ask".into()))));
    // A repeat of what is stored changes nothing.
    assert_eq!(set(&f, both).await.unwrap(), answer(AUTO, ASK));
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn auto_to_open_needs_the_step_up_and_a_refusal_changes_nothing() {
    let Some(f) = fixture().await else {
        return;
    };
    let err = set(&f, open(TOKEN, PrChoice::Auto)).await.unwrap_err();
    assert_refused(&err, Code::FailedPrecondition, "step_up_required");
    assert_eq!(f.seed.pr_setting_row().await, None);
    set(&f, open(TOKEN, PrChoice::Ask)).await.unwrap();
    let both = SetPrApprovalRequest {
        merge_pr: Some(ASK),
        ..open(TOKEN, PrChoice::Auto)
    };
    let err = set(&f, both).await.unwrap_err();
    assert_refused(&err, Code::FailedPrecondition, "step_up_required");
    assert_eq!(get(&f, TOKEN).await.unwrap(), answer(ASK, UNSET));
    let ok = set(&f, open(STEP_UP_TOKEN, PrChoice::Auto)).await;
    assert_eq!(ok.unwrap(), answer(AUTO, UNSET));
    assert_eq!(get(&f, TOKEN).await.unwrap(), answer(AUTO, UNSET));
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn ask_and_clearing_need_no_step_up_and_clear_only_the_named_choice() {
    let Some(f) = fixture().await else {
        return;
    };
    set(&f, open(STEP_UP_TOKEN, PrChoice::Auto)).await.unwrap();
    // Going from auto to ask removes no question.
    let asked = set(&f, open(TOKEN, PrChoice::Ask)).await.unwrap();
    assert_eq!(asked, answer(ASK, UNSET));
    let both = SetPrApprovalRequest {
        merge_pr: Some(ASK),
        ..open(TOKEN, PrChoice::Ask)
    };
    assert_eq!(set(&f, both).await.unwrap(), answer(ASK, ASK));
    let clear_open = SetPrApprovalRequest {
        clear_open_pr: true,
        ..req(TOKEN)
    };
    assert_eq!(set(&f, clear_open).await.unwrap(), answer(UNSET, ASK));
    assert_eq!(
        f.seed.pr_setting_row().await,
        Some((None, Some("ask".into())))
    );
    let clear_merge = SetPrApprovalRequest {
        clear_merge_pr: true,
        ..req(TOKEN)
    };
    assert_eq!(set(&f, clear_merge).await.unwrap(), answer(UNSET, UNSET));
    assert_eq!(get(&f, TOKEN).await.unwrap(), answer(UNSET, UNSET));
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn an_automatic_merge_is_refused_even_with_the_step_up_and_stores_nothing() {
    let Some(f) = fixture().await else {
        return;
    };
    for token in [TOKEN, STEP_UP_TOKEN] {
        let err = set(&f, merge(token, PrChoice::Auto)).await.unwrap_err();
        assert_refused(&err, Code::InvalidArgument, "pr_merge_auto_unavailable");
        let mixed = SetPrApprovalRequest {
            open_pr: Some(ASK),
            ..merge(token, PrChoice::Auto)
        };
        let err = set(&f, mixed).await.unwrap_err();
        assert_refused(&err, Code::InvalidArgument, "pr_merge_auto_unavailable");
    }
    assert_eq!(f.seed.pr_setting_row().await, None);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn an_empty_a_contradictory_or_unspecified_request_is_refused_and_stores_nothing() {
    let Some(f) = fixture().await else {
        return;
    };
    let cases = [
        (req(STEP_UP_TOKEN), "pr_approval_nothing_to_change"),
        (
            SetPrApprovalRequest {
                clear_open_pr: true,
                ..open(STEP_UP_TOKEN, PrChoice::Ask)
            },
            "pr_choice_set_and_cleared",
        ),
        (
            SetPrApprovalRequest {
                clear_merge_pr: true,
                ..merge(STEP_UP_TOKEN, PrChoice::Ask)
            },
            "pr_choice_set_and_cleared",
        ),
        (
            open(STEP_UP_TOKEN, PrChoice::Unspecified),
            "pr_choice_invalid",
        ),
        (
            SetPrApprovalRequest {
                open_pr: Some(99),
                ..req(STEP_UP_TOKEN)
            },
            "pr_choice_invalid",
        ),
    ];
    for (request, message) in cases {
        let err = set(&f, request.clone()).await.unwrap_err();
        assert_refused(&err, Code::InvalidArgument, message);
    }
    assert_eq!(f.seed.pr_setting_row().await, None);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn another_user_is_unaffected_and_sees_only_their_own_choices() {
    let Some(f) = fixture().await else {
        return;
    };
    let other = Seed::new(f.seed.pool.clone()).await;
    f.h.users.link("sub-other", &other.user);
    set(&f, open(STEP_UP_TOKEN, PrChoice::Auto)).await.unwrap();
    assert_eq!(get(&f, "sub-other").await.unwrap(), answer(UNSET, UNSET));
    set(&f, open("sub-other", PrChoice::Ask)).await.unwrap();
    assert_eq!(get(&f, TOKEN).await.unwrap(), answer(AUTO, UNSET));
    assert_eq!(get(&f, "sub-other").await.unwrap(), answer(ASK, UNSET));
    assert_eq!(
        other.pr_setting_row().await,
        Some((Some("ask".into()), None))
    );
    other.cleanup().await;
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn the_column_refuses_a_merge_other_than_ask_so_it_cannot_be_stored() {
    let Some(f) = fixture().await else {
        return;
    };
    for bad in ["auto", "always"] {
        let refused = f.seed.try_set_pr_approval(None, Some(bad)).await;
        let err = refused.unwrap_err();
        assert!(err.to_string().contains("pr_approval_setting"), "{err}");
    }
    assert_eq!(f.seed.pr_setting_row().await, None);
    f.seed.try_set_pr_approval(None, Some("ask")).await.unwrap();
    assert_eq!(get(&f, TOKEN).await.unwrap(), answer(UNSET, ASK));
    f.seed.cleanup_dev().await;
}

/// The Guard saw `COMMIT_A` pushed to the plan's branch.
async fn pushed(f: &Fixture) {
    let update = RefUpdate {
        r#ref: format!("refs/heads/{BRANCH}"),
        old_sha: "0".repeat(40),
        new_sha: COMMIT_A.into(),
    };
    let (store, seed) = (&f.h.deps.store, &f.seed);
    let updates = [update];
    let insert = store.insert_observed_pushes(&seed.user, &seed.agent, REPO_KEY, &updates);
    insert.await.unwrap();
}

/// `cleanup_dev`, plus the user's observed pushes.
async fn cleanup_gated(f: &Fixture) {
    let mut tx = f.seed.pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(&f.seed.user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM policy.observed_push")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    f.seed.cleanup_dev().await;
}

/// A fixture whose open tool has its role, whose gate passed on `COMMIT_A` against `BASE_1`, whose
/// branch has an observed push of `COMMIT_A`, and whose probes answer both.
async fn gated() -> Option<(Fixture, Arc<RecordingExec>)> {
    let mut f = fixture().await?;
    f.h.risk.dev_roles.set(OPEN_TOOL, "open_pr");
    let grant = (OPEN_TOOL.to_string(), GrantMode::Allow);
    f.h.principals.extra_grants.lock().unwrap().extend([grant]);
    let rec = Arc::new(RecordingExec::default());
    f.h.deps.executor = rec.clone();
    rec.commit(BRANCH_PROBE, COMMIT_A);
    rec.commit(BASE_PROBE, BASE_1);
    f.seed.require_gate(true).await;
    let plan = f.seed.add_plan("ready_to_ship").await;
    f.seed.set_gate(&plan, "passed", COMMIT_A, false).await;
    f.seed.set_gate_base(&plan, BASE_1).await;
    pushed(&f).await;
    Some((f, rec))
}

fn open_call(f: &Fixture) -> ActionRequest {
    let mut call = f.seed.request();
    call.tool_ref = format!("{OPEN_TOOL}@1:send");
    let args = json!({"base": "main", "head": BRANCH, "owner": OWNER, "repo": REPO});
    call.arguments = args.to_string().into_bytes();
    call
}

#[tokio::test]
async fn an_open_asks_until_auto_is_set_then_dispatches_without_an_approval() {
    let Some((f, rec)) = gated().await else {
        return;
    };
    let asked = f.propose(open_call(&f)).await;
    assert_eq!(asked.outcome(), Outcome::Ask, "{asked:?}");
    assert_eq!(asked.stage, "pr_approval");
    assert_eq!(rec.names().len(), 0);
    set(&f, open(STEP_UP_TOKEN, PrChoice::Auto)).await.unwrap();
    let out = f.propose(open_call(&f)).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{out:?}");
    assert!(out.approval_id.is_empty(), "{out:?}");
    assert_eq!(rec.names(), [BRANCH_PROBE, BASE_PROBE, OPEN_TOOL]);
    let sent = rec.sent.lock().unwrap().clone();
    assert_eq!(envelope(&sent[2])["params"]["name"], OPEN_TOOL);
    // Back to ask: the next open asks again.
    set(&f, open(TOKEN, PrChoice::Ask)).await.unwrap();
    let again = f.propose(open_call(&f)).await;
    assert_eq!(again.outcome(), Outcome::Ask, "{again:?}");
    assert_eq!(rec.names().len(), 3);
    cleanup_gated(&f).await;
}

/// Serves a lazy-store Guard over mTLS and calls both RPCs from the SVID `uri` with an invalid
/// token; the codes and messages come back.
async fn call_as(ca: &TestCa, uri: &str) -> [(Code, String); 2] {
    let deps = Arc::new(Harness::new(lazy_store()).deps);
    let svid = |uri: &str| {
        let s = ca.issue(uri);
        MtlsConfig::from_pems(s.cert_pem, s.key_pem, ca.ca_pem())
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(svid("spiffe://magnet.local/policy-guard").server_tls())
        .unwrap()
        .add_service(Guard::new(deps).into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    let tls = svid(uri).client_tls(TEST_DNS_NAME);
    let url = format!("https://{TEST_DNS_NAME}:{port}");
    let endpoint = Endpoint::from_shared(url).unwrap().tls_config(tls).unwrap();
    let mut client = PolicyGuardClient::new(endpoint.connect().await.unwrap());
    let get = GetPrApprovalRequest {
        user_oidc_token: "bad".into(),
    };
    let set = SetPrApprovalRequest {
        open_pr: Some(ASK),
        ..req("bad")
    };
    let got = client.get_pr_approval(get).await.unwrap_err();
    let put = client.set_pr_approval(set).await.unwrap_err();
    [got, put].map(|e| (e.code(), e.message().to_string()))
}

#[tokio::test]
async fn only_the_platform_api_may_call_them() {
    let ca = TestCa::new();
    let agent = format!("spiffe://magnet.local/agent/{}", new_id());
    for uri in [agent.as_str(), "spiffe://magnet.local/egress-proxy"] {
        for (code, message) in call_as(&ca, uri).await {
            assert_eq!(
                (code, message.as_str()),
                (Code::PermissionDenied, "caller_not_allowed")
            );
        }
    }
    // The platform API passes the caller check and reaches the token check.
    for (code, message) in call_as(&ca, "spiffe://magnet.local/platform-api").await {
        assert_eq!(
            (code, message.as_str()),
            (Code::Unauthenticated, "invalid_token")
        );
    }
}
