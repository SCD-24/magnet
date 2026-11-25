//! `IntentJudge` client over a real gRPC wire against a model-gateway-shaped stub, and the
//! guard's use of it (DB-gated parts need `DATABASE_URL`).
// tonic stubs return `Result<_, tonic::Status>`; that shape is fixed by tonic.
#![allow(clippy::result_large_err)]
mod common;
// Not in `common`: computer-runtime includes `common/mod.rs` by path and has no tracing-subscriber.
#[path = "common/log_capture.rs"]
mod log_capture;

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::stub::{serve, serve_delayed, Judge};
use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{GrantMode, JudgeRequest, JudgeResponse, JudgeVerdict, Outcome};
use log_capture::{start_log_capture, take_log};
use policy_guard::clients::{check_peers, check_plaintext, ClientError, GrpcClients, IntentJudge};
use policy_guard::store::Store;
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tonic::{Code, Status};

const TIMEOUT: Duration = Duration::from_secs(10);

fn request() -> JudgeRequest {
    JudgeRequest {
        task_id: "T".into(),
        agent_id: "A".into(),
        user_id: "U".into(),
        tool_ref: "mail@1:send".into(),
        action_summary: "mail@1:send -> x".into(),
        destination: "https://api.example.com/v1/send".into(),
        justification: "because".into(),
        taint: vec![],
        task_goal: "summarise inbox".into(),
        task_goal_trusted: true,
        original_user_request: String::new(),
        agent_handle: String::new(),
    }
}

#[allow(clippy::unnecessary_wraps)] // handler closures must return a Result
fn reply(verdict: JudgeVerdict) -> Result<JudgeResponse, Status> {
    Ok(JudgeResponse {
        verdict: verdict as i32,
        reason: "r".into(),
    })
}

async fn plain_client(
    handler: impl Fn(JudgeRequest) -> Result<JudgeResponse, Status> + Send + Sync + 'static,
) -> GrpcClients {
    let port = serve::<Judge, _, _>(handler, None).await;
    plain_to(port, TIMEOUT)
}

fn plain_to(port: u16, timeout: Duration) -> GrpcClients {
    let ca = TestCa::new();
    let svid = ca.issue("spiffe://magnet.local/policy-guard");
    let tls = MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem());
    GrpcClients::connect(&format!("http://127.0.0.1:{port}"), &tls)
        .unwrap()
        .with_judge_timeout(timeout)
}

#[tokio::test]
async fn request_fields_and_verdicts_cross_the_wire() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    let client = plain_client(move |req| {
        let verdict = match req.tool_ref.as_str() {
            "ask" => JudgeVerdict::Ask,
            "block" => JudgeVerdict::Block,
            "none" => JudgeVerdict::Unspecified,
            _ => JudgeVerdict::Allow,
        };
        sink.lock().unwrap().push(req);
        reply(verdict)
    })
    .await;
    for (tool, want) in [
        ("mail", JudgeVerdict::Allow),
        ("ask", JudgeVerdict::Ask),
        ("block", JudgeVerdict::Block),
        ("none", JudgeVerdict::Unspecified),
    ] {
        let req = JudgeRequest {
            tool_ref: tool.into(),
            ..request()
        };
        assert_eq!(
            client.judge(req).await.unwrap(),
            (want, "r".into()),
            "{tool}"
        );
    }
    let seen = seen.lock().unwrap();
    assert_eq!(seen[0].task_goal, "summarise inbox");
    assert!(seen[0].task_goal_trusted);
    assert_eq!(seen[0].user_id, "U");
}

#[tokio::test]
async fn every_server_error_leaves_the_judge_unavailable() {
    for code in [
        Code::Unimplemented,
        Code::PermissionDenied,
        Code::FailedPrecondition,
        Code::ResourceExhausted,
        Code::Unavailable,
        Code::InvalidArgument,
        Code::Internal,
    ] {
        let client = plain_client(move |_: JudgeRequest| Err(Status::new(code, "x"))).await;
        let err = client.judge(request()).await.unwrap_err();
        assert!(
            matches!(err, ClientError::Unavailable(_)),
            "{code:?}: {err:?}"
        );
    }
}

#[tokio::test]
async fn connection_refused_is_unavailable() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let client = plain_to(port, TIMEOUT);
    let err = client.judge(request()).await.unwrap_err();
    assert!(matches!(err, ClientError::Unavailable(_)));
}

#[tokio::test]
async fn tls_failure_is_unavailable() {
    // An https client against a plaintext server cannot complete the handshake.
    let port = serve::<Judge, _, _>(|_: JudgeRequest| reply(JudgeVerdict::Allow), None).await;
    let ca = TestCa::new();
    let svid = ca.issue("spiffe://magnet.local/policy-guard");
    let tls = MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem());
    let client = GrpcClients::connect(&format!("https://{TEST_DNS_NAME}:{port}"), &tls)
        .unwrap()
        .with_judge_timeout(TIMEOUT);
    let err = client.judge(request()).await.unwrap_err();
    assert!(matches!(err, ClientError::Unavailable(_)));
}

#[tokio::test]
async fn mutual_tls_wire_succeeds() {
    let ca = TestCa::new();
    let mk = |uri: &str| {
        let svid = ca.issue(uri);
        MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
    };
    let server = mk("spiffe://magnet.local/model-gateway");
    let port = serve::<Judge, _, _>(
        |_: JudgeRequest| reply(JudgeVerdict::Block),
        Some(server.server_tls()),
    )
    .await;
    let client = GrpcClients::connect(
        &format!("https://{TEST_DNS_NAME}:{port}"),
        &mk("spiffe://magnet.local/policy-guard"),
    )
    .unwrap()
    .with_judge_timeout(TIMEOUT);
    assert_eq!(
        client.judge(request()).await.unwrap(),
        (JudgeVerdict::Block, "r".into())
    );
}

#[tokio::test]
async fn a_slow_judge_hits_the_deadline_and_returns_quickly() {
    let port = serve_delayed::<Judge, _, _>(
        |_: JudgeRequest| reply(JudgeVerdict::Allow),
        None,
        Duration::from_secs(5),
    )
    .await;
    let client = plain_to(port, Duration::from_millis(200));
    let started = Instant::now();
    let err = client.judge(request()).await.unwrap_err();
    assert!(matches!(err, ClientError::Unavailable(_)));
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "{:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn failures_log_codes_never_request_text() {
    start_log_capture();
    let seeds = [
        "SEED-GOAL-7741",
        "SEED-JUST-7742",
        "SEED-SUMMARY-7743",
        "SEED-TAINT-7744",
    ];
    let req = JudgeRequest {
        task_goal: seeds[0].into(),
        justification: seeds[1].into(),
        action_summary: seeds[2].into(),
        taint: vec![seeds[3].into()],
        ..request()
    };
    // The server echoes the seeded strings in its error message.
    let client =
        plain_client(|r: JudgeRequest| Err(Status::internal(format!("boom {}", r.task_goal))))
            .await;
    client.judge(req.clone()).await.unwrap_err();
    let slow = serve_delayed::<Judge, _, _>(
        |_: JudgeRequest| reply(JudgeVerdict::Allow),
        None,
        Duration::from_secs(5),
    )
    .await;
    plain_to(slow, Duration::from_millis(100))
        .judge(req)
        .await
        .unwrap_err();
    let log = take_log();
    assert!(log.contains("intent judge call failed"), "{log}");
    assert!(log.contains("intent judge timed out"), "{log}");
    for s in seeds {
        assert!(!log.contains(s), "{s} leaked into logs: {log}");
    }
}

#[test]
fn plaintext_peer_warns_outside_production_and_https_passes() {
    start_log_capture();
    check_plaintext("INTENT_JUDGE_URL", "https://model-gateway:4102", true).unwrap();
    check_plaintext("INTENT_JUDGE_URL", "https://model-gateway:4102", false).unwrap();
    assert_eq!(take_log(), "");
    check_plaintext("EXECUTOR_URL", "http://connector-runner:4121", false).unwrap();
    let log = take_log();
    assert!(log.contains("grpc_peer_plaintext"), "{log}");
    assert!(log.contains("EXECUTOR_URL"), "{log}");
    assert!(!log.contains("connector-runner"), "{log}");
}

#[test]
fn plaintext_peer_refuses_production_naming_the_setting() {
    start_log_capture();
    let err = check_plaintext("EXECUTOR_URL", "http://connector-runner:4121", true).unwrap_err();
    assert!(err.contains("EXECUTOR_URL"), "{err}");
    assert!(!err.contains("connector-runner"), "{err}");
    assert!(!take_log().contains("connector-runner"));
}

#[test]
fn peer_check_skips_unset_optional_peer_and_stops_at_plaintext() {
    start_log_capture();
    let unset = [
        ("PRINCIPALS_URL", Some("https://agent-registry:4101")),
        ("COMPUTER_KEYS_URL", None),
    ];
    check_peers(&unset, true).unwrap();
    assert_eq!(take_log(), "");
    let plain = [
        ("PRINCIPALS_URL", Some("https://agent-registry:4101")),
        ("EGRESS_KEYS_URL", Some("http://egress-proxy:4211")),
    ];
    let err = check_peers(&plain, true).unwrap_err();
    assert!(err.contains("EGRESS_KEYS_URL"), "{err}");
    check_peers(&plain, false).unwrap();
    assert!(take_log().contains("EGRESS_KEYS_URL"));
}

// ---- the guard's use of the judge (database) ----

async fn setup() -> Option<(Seed, Harness)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Allow;
    Some((seed, h))
}

async fn set_task(seed: &Seed, goal: Option<&str>, hop: i32, requested_by: Option<&str>) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "UPDATE runtime.task SET goal = $1, hop = $2, requested_by = $3 WHERE id = $4::text",
    )
    .bind(goal)
    .bind(hop)
    .bind(requested_by)
    .bind(&seed.task)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

async fn propose(h: &Harness, seed: &Seed) -> guard_proto::guard::v1::ActionOutcome {
    policy_guard::api::propose_action(&h.deps, &seed.agent, seed.request())
        .await
        .unwrap()
}

#[tokio::test]
async fn judge_receives_goal_and_trust_from_the_task() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let long = format!("{}é", "a".repeat(1999)); // 2001 bytes; 'é' straddles the limit
    #[allow(clippy::type_complexity)]
    let cases: [(Option<&str>, i32, Option<&str>, &str, bool); 6] = [
        (Some("do the thing"), 0, Some("user"), "do the thing", true),
        (
            Some("nightly digest"),
            0,
            Some("scheduler"),
            "nightly digest",
            true,
        ),
        (
            Some("wired by agent"),
            1,
            Some("agent:01ARZ3NDEKTSV4RRFFQ69G5FAV"),
            "wired by agent",
            false,
        ),
        (Some("hop only"), 2, None, "hop only", false),
        (None, 0, Some("user"), "", true),
        (Some(long.as_str()), 0, Some("user"), &long[..1999], true),
    ];
    for (goal, hop, by, want_goal, want_trusted) in cases {
        set_task(&seed, goal, hop, by).await;
        assert_eq!(propose(&h, &seed).await.outcome(), Outcome::Allow);
        let last = h.judge.last.lock().unwrap().clone().unwrap();
        if want_goal.len() > 1999 || goal.is_some_and(|g| g.len() > 2000) {
            // Over the cap the goal is cut and marked (#896); the cut text is a prefix of it.
            let cut = last.task_goal.split("\n…[truncated, ").next().unwrap();
            assert!(goal.unwrap().starts_with(cut), "{goal:?}");
            assert!(last.task_goal.ends_with(" bytes omitted]"), "{goal:?}");
        } else {
            assert_eq!(last.task_goal, want_goal, "{goal:?}");
        }
        assert_eq!(
            last.task_goal_trusted, want_trusted,
            "{goal:?} hop {hop} {by:?}"
        );
        assert!(last.task_goal.len() <= 2000);
    }
    seed.cleanup().await;
}

/// Makes the seeded task a routine task: `routine_id` and the author of its goal as the
/// scheduler copies them at the fire (`NULL` for a task fired before 0226).
async fn set_routine_task(seed: &Seed, goal_author: Option<&str>) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "UPDATE runtime.task SET goal = 'nightly digest', hop = 0, requested_by = 'scheduler', \
         routine_id = $1::public.ulid, goal_author = $2 WHERE id = $3::text",
    )
    .bind(&seed.agent)
    .bind(goal_author)
    .bind(&seed.task)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// #897: a routine's goal is trusted intent only when the user wrote the prompt. A routine an
/// agent created or edited, and one with no recorded author, reach the judge as the claimed goal.
#[tokio::test]
async fn judge_trusts_a_routine_goal_only_when_the_user_wrote_it() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let by_agent = format!("agent:{}", seed.agent);
    let cases = [
        (Some("user"), true),
        (Some(by_agent.as_str()), false),
        (None, false),
    ];
    for (author, want_trusted) in cases {
        set_routine_task(&seed, author).await;
        assert_eq!(propose(&h, &seed).await.outcome(), Outcome::Allow);
        let last = h.judge.last.lock().unwrap().clone().unwrap();
        assert_eq!(last.task_goal, "nightly digest", "{author:?}");
        assert_eq!(
            last.task_goal_trusted, want_trusted,
            "goal_author {author:?}"
        );
    }
    seed.cleanup().await;
}

/// Puts the seeded task in run `run`.
async fn set_run(seed: &Seed, run: &str) {
    let mut tx = seed.tx().await;
    sqlx::query("UPDATE runtime.task SET run_id = $1::text WHERE id = $2::text")
        .bind(run)
        .bind(&seed.task)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

/// A task of `seed`'s user that is the root user request of run `run`, with goal `message`.
async fn add_root_request(seed: &Seed, run: &str, message: &str) {
    let root = seed.sibling().await;
    let mut tx = root.tx().await;
    sqlx::query(
        "UPDATE runtime.task SET goal = $1, hop = 0, requested_by = 'user', run_id = $2::text, \
         source_event_id = $2::text WHERE id = $3::text",
    )
    .bind(message)
    .bind(run)
    .bind(&root.task)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// The last judge request after a judged ALLOW.
async fn judged(h: &Harness, seed: &Seed) -> JudgeRequest {
    assert_eq!(propose(h, seed).await.outcome(), Outcome::Allow);
    h.judge.last.lock().unwrap().clone().unwrap()
}

/// A hop 1 task is judged against the root user message of its run, while its own goal stays
/// untrusted; a routine task and a task whose goal is that message send none, and a long message
/// is cut like the goal.
#[tokio::test]
async fn the_judge_receives_the_runs_original_user_request() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let run = common::new_id();
    add_root_request(&seed, &run, "please tidy my inbox").await;
    set_run(&seed, &run).await;
    let agent = format!("agent:{}", seed.agent);
    set_task(&seed, Some("wired by agent"), 1, Some(&agent)).await;
    let last = judged(&h, &seed).await;
    assert_eq!(last.original_user_request, "please tidy my inbox");
    assert_eq!(last.task_goal, "wired by agent");
    assert!(!last.task_goal_trusted);
    // The task's goal is the run's request: nothing to add.
    set_task(&seed, Some("please tidy my inbox"), 1, Some(&agent)).await;
    assert_eq!(judged(&h, &seed).await.original_user_request, "");
    // A routine task in the same run sends none.
    set_routine_task(&seed, Some("user")).await;
    assert_eq!(judged(&h, &seed).await.original_user_request, "");
    // Over 2000 bytes the request is cut and marked like the goal.
    let long_run = common::new_id();
    let long = format!("{}é", "a".repeat(1999));
    add_root_request(&seed, &long_run, &long).await;
    set_run(&seed, &long_run).await;
    let mut tx = seed.tx().await;
    sqlx::query("UPDATE runtime.task SET routine_id = NULL WHERE id = $1::text")
        .bind(&seed.task)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    set_task(&seed, Some("wired by agent"), 1, Some(&agent)).await;
    let sent = judged(&h, &seed).await.original_user_request;
    assert!(sent.len() <= 2000, "{}", sent.len());
    let cut = sent.split("\n…[truncated, ").next().unwrap();
    assert!(long.starts_with(cut) && cut.len() < long.len());
    assert!(sent.ends_with(" bytes omitted]"), "{sent:?}");
    assert_eq!(h.judge.calls.load(Ordering::SeqCst), 4);
    seed.cleanup().await;
}

/// Another user's root request in a run of the same id is never read.
#[tokio::test]
async fn another_users_run_request_is_never_sent() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let other = Seed::new(seed.pool.clone()).await;
    let run = common::new_id();
    add_root_request(&other, &run, "SEED-OTHER-TENANT-7761").await;
    set_run(&seed, &run).await;
    set_task(&seed, Some("wired by agent"), 1, Some("agent:x")).await;
    let last = judged(&h, &seed).await;
    assert_eq!(last.original_user_request, "");
    assert!(!format!("{last:?}").contains("SEED-OTHER-TENANT-7761"));
    other.cleanup().await;
    seed.cleanup().await;
}

/// The Agent Registry's principal with a handle.
struct HandlePrincipals(Arc<common::FakePrincipals>);

#[async_trait::async_trait]
impl policy_guard::clients::Principals for HandlePrincipals {
    async fn get_agent_principal(
        &self,
        req: guard_proto::guard::v1::GetAgentPrincipalRequest,
    ) -> Result<guard_proto::guard::v1::AgentPrincipal, ClientError> {
        let principal = self.0.get_agent_principal(req).await?;
        Ok(guard_proto::guard::v1::AgentPrincipal {
            handle: "inbox-helper".into(),
            ..principal
        })
    }

    async fn list_grants(
        &self,
        req: guard_proto::guard::v1::ListGrantsRequest,
    ) -> Result<guard_proto::guard::v1::ListGrantsResponse, ClientError> {
        self.0.list_grants(req).await
    }
}

#[tokio::test]
async fn the_judge_receives_the_agents_handle() {
    let Some((seed, mut h)) = setup().await else {
        return;
    };
    h.deps.principals = Arc::new(HandlePrincipals(h.principals.clone()));
    assert_eq!(judged(&h, &seed).await.agent_handle, "inbox-helper");
    seed.cleanup().await;
}

#[tokio::test]
async fn non_judged_decisions_never_call_the_judge() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    // Grant needs approval: ASK before the judge.
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Approve;
    assert_eq!(propose(&h, &seed).await.outcome(), Outcome::Ask);
    // Denied grant.
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Deny;
    assert_eq!(propose(&h, &seed).await.outcome(), Outcome::Block);
    // Deny rule.
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Allow;
    seed.add_deny_rule().await;
    assert_eq!(propose(&h, &seed).await.outcome(), Outcome::Block);
    assert_eq!(h.judge.calls.load(Ordering::SeqCst), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn judged_decision_calls_the_judge_exactly_once() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    assert_eq!(propose(&h, &seed).await.outcome(), Outcome::Allow);
    assert_eq!(h.judge.calls.load(Ordering::SeqCst), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn approved_retry_with_a_healthy_judge_is_allowed_and_dispatched() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Approve;
    let req = seed.request();
    let first = policy_guard::api::propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(first.outcome(), Outcome::Ask);
    seed.set_approval_status(&req.request_id, "approved").await;
    let again = policy_guard::api::propose_action(&h.deps, &seed.agent, req)
        .await
        .unwrap();
    assert_eq!(again.outcome(), Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    assert_eq!(h.judge.calls.load(Ordering::SeqCst), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn real_client_failures_and_verdicts_map_to_guard_outcomes() {
    let Some((seed, mut h)) = setup().await else {
        return;
    };
    let mode = Arc::new(Mutex::new(Code::Ok));
    let verdict = Arc::new(Mutex::new(JudgeVerdict::Allow));
    let (m, v) = (mode.clone(), verdict.clone());
    let client = plain_client(move |_: JudgeRequest| match *m.lock().unwrap() {
        Code::Ok => reply(*v.lock().unwrap()),
        code => Err(Status::new(code, "x")),
    })
    .await;
    h.deps.judge = Arc::new(client);
    for (code, v, want, reason) in [
        (Code::Ok, JudgeVerdict::Allow, Outcome::Allow, ""),
        (Code::Ok, JudgeVerdict::Ask, Outcome::Ask, "judge_ask"),
        (Code::Ok, JudgeVerdict::Block, Outcome::Block, "judge_block"),
        (
            Code::Ok,
            JudgeVerdict::Unspecified,
            Outcome::Ask,
            "judge_unavailable",
        ),
        (
            Code::Unimplemented,
            JudgeVerdict::Allow,
            Outcome::Ask,
            "judge_unavailable",
        ),
        (
            Code::PermissionDenied,
            JudgeVerdict::Allow,
            Outcome::Ask,
            "judge_unavailable",
        ),
        (
            Code::FailedPrecondition,
            JudgeVerdict::Allow,
            Outcome::Ask,
            "judge_unavailable",
        ),
        (
            Code::ResourceExhausted,
            JudgeVerdict::Allow,
            Outcome::Ask,
            "judge_unavailable",
        ),
        (
            Code::Unavailable,
            JudgeVerdict::Allow,
            Outcome::Ask,
            "judge_unavailable",
        ),
    ] {
        *mode.lock().unwrap() = code;
        *verdict.lock().unwrap() = v;
        let out = propose(&h, &seed).await;
        assert_eq!(out.outcome(), want, "{code:?} {v:?}");
        if !reason.is_empty() {
            assert_eq!(out.reason, reason, "{code:?} {v:?}");
        }
    }
    seed.cleanup().await;
}

/// The `judge_reason` key of the task's `policy.decision` events, oldest first.
async fn judge_reasons(seed: &Seed) -> Vec<Option<String>> {
    let events = seed.task_events("policy.decision").await;
    events
        .iter()
        .map(|e| {
            e.get("judge_reason")
                .map(|v| v.as_str().unwrap().to_string())
        })
        .collect()
}

#[tokio::test]
async fn a_judge_block_and_ask_record_their_reason_only_in_the_decision_event() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    start_log_capture();
    // A control character and a newline are dropped; the rest of the text stays.
    *h.judge.reason.lock().unwrap() = "SEED-REASON-7751\nmore\u{7}".into();
    let mut outs = Vec::new();
    for (verdict, want) in [
        (JudgeVerdict::Block, Outcome::Block),
        (JudgeVerdict::Ask, Outcome::Ask),
    ] {
        *h.judge.verdict.lock().unwrap() = Some(verdict);
        let out = propose(&h, &seed).await;
        assert_eq!(out.outcome(), want);
        outs.push(out);
    }
    let want = Some("SEED-REASON-7751more".to_string());
    assert_eq!(judge_reasons(&seed).await, vec![want.clone(), want]);
    for out in &outs {
        assert!(!format!("{out:?}").contains("SEED-REASON-7751"), "{out:?}");
    }
    let outcomes = seed.task_events("tool.outcome").await;
    assert_eq!(outcomes.len(), 1);
    assert!(!format!("{outcomes:?}").contains("SEED-REASON-7751"));
    let log = take_log();
    assert!(!log.contains("SEED-REASON-7751"), "{log}");
    let rows: Vec<(String,)> = {
        let mut tx = seed.tx().await;
        let r =
            sqlx::query_as("SELECT reason FROM policy.policy_decision WHERE task_id = $1::text")
                .bind(&seed.task)
                .fetch_all(&mut *tx)
                .await
                .unwrap();
        tx.rollback().await.unwrap();
        r
    };
    assert_eq!(rows.len(), 2);
    assert!(
        rows.iter().all(|(r,)| !r.contains("SEED-REASON")),
        "{rows:?}"
    );
    seed.cleanup().await;
}

#[tokio::test]
async fn a_judge_reason_is_cut_to_200_characters() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    *h.judge.reason.lock().unwrap() = "x".repeat(500);
    *h.judge.verdict.lock().unwrap() = Some(JudgeVerdict::Block);
    propose(&h, &seed).await;
    assert_eq!(judge_reasons(&seed).await, vec![Some("x".repeat(200))]);
    seed.cleanup().await;
}

#[tokio::test]
async fn other_decisions_record_no_judge_reason() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    *h.judge.reason.lock().unwrap() = "SEED-REASON-7752".into();
    // Judge allow, judge unavailable (down), and a grant ASK and a deny-rule BLOCK before the judge.
    assert_eq!(propose(&h, &seed).await.outcome(), Outcome::Allow);
    h.judge.down.store(true, Ordering::SeqCst);
    assert_eq!(propose(&h, &seed).await.outcome(), Outcome::Ask);
    h.judge.down.store(false, Ordering::SeqCst);
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Approve;
    assert_eq!(propose(&h, &seed).await.outcome(), Outcome::Ask);
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Allow;
    seed.add_deny_rule().await;
    assert_eq!(propose(&h, &seed).await.outcome(), Outcome::Block);
    assert_eq!(judge_reasons(&seed).await, vec![None; 4]);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_replayed_judge_block_records_no_second_event() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    *h.judge.reason.lock().unwrap() = "SEED-REASON-7753".into();
    *h.judge.verdict.lock().unwrap() = Some(JudgeVerdict::Block);
    let req = seed.request();
    let first = policy_guard::api::propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    let again = policy_guard::api::propose_action(&h.deps, &seed.agent, req)
        .await
        .unwrap();
    assert_eq!(first.decision_id, again.decision_id);
    assert_eq!(again.reason, "judge_block");
    assert_eq!(
        judge_reasons(&seed).await,
        vec![Some("SEED-REASON-7753".to_string())]
    );
    seed.cleanup().await;
}

#[tokio::test]
async fn a_judge_block_under_skip_all_records_its_reason() {
    let Some(f) = common::gate::Fixture::new(policy_guard::config::GateMode::Enforce).await else {
        return;
    };
    f.skip_all_on().await;
    *f.h.judge.reason.lock().unwrap() = "SEED-REASON-7754".into();
    *f.h.judge.verdict.lock().unwrap() = Some(JudgeVerdict::Block);
    let out = f.propose(f.seed.request()).await;
    assert_eq!(out.outcome(), Outcome::Block);
    assert!(!format!("{out:?}").contains("SEED-REASON-7754"));
    assert_eq!(
        judge_reasons(&f.seed).await,
        vec![Some("SEED-REASON-7754".to_string())]
    );
    // A judge ASK that skip-all lifts to an ALLOW records none.
    *f.h.judge.verdict.lock().unwrap() = Some(JudgeVerdict::Ask);
    assert_eq!(f.propose(f.seed.request()).await.outcome(), Outcome::Allow);
    assert_eq!(judge_reasons(&f.seed).await.len(), 2);
    assert_eq!(judge_reasons(&f.seed).await[1], None);
    f.seed.cleanup().await;
}
