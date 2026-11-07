//! The worker-executed `routines` tool: the guard decides, records and returns an empty result;
//! it dispatches nothing and mints no execution token (DB-gated on `DATABASE_URL`; the risk
//! registry and the judge are fakes).
mod common;

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{
    ActionRequest, GetToolRiskRequest, GetToolRisksRequest, GetToolRisksResponse, GrantMode,
    Outcome, RiskClass, ToolRiskInfo, ToolRiskResult,
};
use policy_guard::api::propose_action;
use policy_guard::clients::{ClientError, ToolRisk};
use policy_guard::store::Store;
use std::sync::atomic::Ordering::SeqCst;

const ROUTINES_DESTINATION: &str = "internal:routines";

/// Registry fake reporting `internal:routines` for the routines tool at a settable risk class.
struct RoutinesRisk(AtomicU8);

impl RoutinesRisk {
    fn info(&self, tool_ref: &str) -> ToolRiskInfo {
        ToolRiskInfo {
            tool_id: "routines".into(),
            version: "1".into(),
            action: tool_ref.rsplit(':').next().unwrap_or_default().into(),
            risk_class: i32::from(self.0.load(Ordering::SeqCst)),
            allowed_domains: vec![ROUTINES_DESTINATION.into()],
            destination_arg: String::new(),
            max_redirects: 0,
            ..Default::default()
        }
    }

    fn set(&self, class: RiskClass) {
        self.0.store(class as u8, Ordering::SeqCst);
    }
}

#[async_trait]
impl ToolRisk for RoutinesRisk {
    async fn get_tool_risk(&self, req: GetToolRiskRequest) -> Result<ToolRiskInfo, ClientError> {
        Ok(self.info(&req.tool_ref))
    }

    async fn get_tool_risks(
        &self,
        req: GetToolRisksRequest,
    ) -> Result<GetToolRisksResponse, ClientError> {
        let results = req
            .tool_refs
            .iter()
            .map(|r| ToolRiskResult {
                tool_ref: r.clone(),
                result: Some(guard_proto::guard::v1::tool_risk_result::Result::Info(
                    self.info(r),
                )),
            })
            .collect();
        Ok(GetToolRisksResponse { results })
    }
}

fn routines_request(seed: &Seed, tool_ref: &str, destination: &str) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = tool_ref.into();
    req.destination = destination.into();
    req.arguments = br#"{"cron":"0 9 * * *","name":"daily"}"#.to_vec();
    req.credential_handle = String::new();
    req
}

fn harness(pool: sqlx::PgPool) -> (Harness, Arc<RoutinesRisk>) {
    let mut h = Harness::new(Store::from_pool(pool));
    let risk = Arc::new(RoutinesRisk(AtomicU8::new(
        RiskClass::WriteReversible as u8,
    )));
    h.deps.tool_risk = risk.clone();
    h.principals.extra_grants.lock().unwrap().extend([
        ("routines".into(), GrantMode::Allow),
        ("files".into(), GrantMode::Allow),
    ]);
    (h, risk)
}

#[tokio::test]
async fn a_granted_create_is_judged_then_allowed_untokened_and_not_dispatched() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let (h, _risk) = harness(pool);
    let req = routines_request(&seed, "routines@1:create", ROUTINES_DESTINATION);
    let out = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(h.judge.calls.load(SeqCst), 1, "a create is judged");
    assert_ne!(out.decision_id, "");
    assert_eq!(out.execution_token, "");
    assert_eq!(out.result, Vec::<u8>::new());
    assert_eq!(h.dispatches(), 0);
    assert_eq!(seed.count_rows("policy.execution_token").await, 0);
    let again = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(again.decision_id, out.decision_id);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_list_is_allowed_without_the_judge() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let (h, risk) = harness(pool);
    risk.set(RiskClass::Read);
    let req = routines_request(&seed, "routines@1:list", ROUTINES_DESTINATION);
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(out.reason, "routines_read");
    assert_eq!(h.judge.calls.load(SeqCst), 0, "a list skips the judge");
    assert_eq!(out.execution_token, "");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_tainted_create_asks_and_an_unattended_delete_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let (h, risk) = harness(pool);
    let mut tainted = routines_request(&seed, "routines@1:create", ROUTINES_DESTINATION);
    tainted.taint = vec!["web".into()];
    let out = propose_action(&h.deps, &seed.agent, tainted).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(out.reason, "tainted_input");

    risk.set(RiskClass::WriteIrreversible);
    let mut delete = routines_request(&seed, "routines@1:delete", ROUTINES_DESTINATION);
    delete.unattended = true;
    let out = propose_action(&h.deps, &seed.agent, delete).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "unattended_high_risk");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_wrong_prefix_or_destination_is_destination_invalid() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let (h, _risk) = harness(pool);
    let cases = [
        ("routines@1:create", "internal:files"),
        ("files@1:write", ROUTINES_DESTINATION),
        ("routines@1:create", "internal:other"),
    ];
    for (tool_ref, destination) in cases {
        let req = routines_request(&seed, tool_ref, destination);
        let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
        assert_eq!(out.outcome(), Outcome::Block, "{tool_ref} {destination}");
        assert_eq!(
            out.reason, "destination_invalid",
            "{tool_ref} {destination}"
        );
    }
    seed.cleanup().await;
}
