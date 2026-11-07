//! MCP tools: the guard builds the JSON-RPC body, signs it as the token's `bh` and POSTs it, and
//! blocks a destination or credential other than the tool's registered ones (DB-gated on
//! `DATABASE_URL`; the risk registry, the executor and the judge are fakes).
mod common;

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use common::{connect, Harness, Seed};
use guard_proto::guard::v1::action_result::Result as ItemResult;
use guard_proto::guard::v1::tool_risk_result::Result as RiskResult;
use guard_proto::guard::v1::{
    ActionBatch, ActionRequest, GetToolRiskRequest, GetToolRisksRequest, GetToolRisksResponse,
    GrantMode, Outcome, RiskClass, ToolRiskInfo, ToolRiskResult,
};
use policy_guard::api::{propose_action, propose_actions};
use policy_guard::clients::{ClientError, ToolRisk};
use policy_guard::store::Store;

const MCP_URL: &str = "https://mcp.example.com/rpc";
const MCP_CREDENTIAL: &str = "mcp-h1";
const TOOL_REF: &str = "mcp_github@1:create_issue";

/// Registry fake reporting one MCP tool bound to `MCP_URL` and `MCP_CREDENTIAL`.
struct McpRisk(AtomicU8);

impl McpRisk {
    fn info(&self) -> ToolRiskInfo {
        ToolRiskInfo {
            tool_id: "mcp_github".into(),
            version: "1".into(),
            action: "create_issue".into(),
            risk_class: i32::from(self.0.load(Ordering::SeqCst)),
            allowed_domains: vec!["mcp.example.com".into()],
            mcp_tool: "create_issue".into(),
            fixed_destination: MCP_URL.into(),
            credential_handle: MCP_CREDENTIAL.into(),
            ..Default::default()
        }
    }
}

#[async_trait]
impl ToolRisk for McpRisk {
    async fn get_tool_risk(&self, _: GetToolRiskRequest) -> Result<ToolRiskInfo, ClientError> {
        Ok(self.info())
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
                result: Some(RiskResult::Info(self.info())),
            })
            .collect();
        Ok(GetToolRisksResponse { results })
    }
}

fn harness(pool: sqlx::PgPool) -> (Harness, Arc<McpRisk>) {
    let mut h = Harness::new(Store::from_pool(pool));
    let risk = Arc::new(McpRisk(AtomicU8::new(RiskClass::Read as u8)));
    h.deps.tool_risk = risk.clone();
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("mcp_github".into(), GrantMode::Allow));
    (h, risk)
}

fn mcp_request(seed: &Seed, destination: &str, credential: &str) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = TOOL_REF.into();
    req.destination = destination.into();
    req.credential_handle = credential.into();
    req.arguments = br#"{"repo":"a/b","title":"t"}"#.to_vec();
    req
}

fn verified_claims(token: &str) -> exec_token::Claims {
    let key = exec_token::SigningKey::from_secret_bytes("test", &[5u8; 32]).unwrap();
    let mut keys = exec_token::KeySet::new();
    assert!(keys.insert("test", &key.public_key_bytes(), 0, 4_000_000_000));
    exec_token::verify(token, &keys, policy_guard::token::unix_now()).unwrap()
}

#[tokio::test]
async fn reads_and_writes_post_the_guard_built_envelope_under_its_body_hash() {
    let Some(pool) = connect().await else { return };
    let read = Seed::new(pool.clone()).await;
    let write = read.sibling().await;
    let (h, risk) = harness(pool);
    for (class, seed) in [
        (RiskClass::Read, &read),
        (RiskClass::WriteReversible, &write),
    ] {
        risk.0.store(class as u8, Ordering::SeqCst);
        let req = mcp_request(seed, MCP_URL, MCP_CREDENTIAL);
        let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
        assert_eq!(out.outcome(), Outcome::Allow, "{class:?}: {}", out.reason);
        let sent = h.exec.last.lock().unwrap().clone().unwrap();
        let expected = format!(
            r#"{{"id":"{}","jsonrpc":"2.0","method":"tools/call","params":{{"arguments":{{"repo":"a/b","title":"t"}},"name":"create_issue"}}}}"#,
            out.decision_id
        );
        assert_eq!(sent.request_body, expected.into_bytes(), "{class:?}");
        assert_eq!(sent.method, "POST", "{class:?}");
        let claims = verified_claims(&sent.execution_token);
        assert_eq!(claims.dst.method, "POST", "{class:?}");
        let bh = exec_token::body_hash(&sent.request_body);
        assert_eq!(claims.bh.as_deref(), Some(bh.as_str()), "{class:?}");
    }
    assert_eq!(h.dispatches(), 2);
    assert_eq!(read.task_events("tool.outcome").await.len(), 1);
    assert_eq!(write.task_events("tool.outcome").await.len(), 1);
    read.cleanup().await;
}

#[tokio::test]
async fn a_write_after_an_mcp_read_in_the_same_task_asks_on_tainted_input() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let (h, risk) = harness(pool);
    risk.0.store(RiskClass::Read as u8, Ordering::SeqCst);
    let read = mcp_request(&seed, MCP_URL, MCP_CREDENTIAL);
    let out = propose_action(&h.deps, &seed.agent, read).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "read: {}", out.reason);
    risk.0
        .store(RiskClass::WriteReversible as u8, Ordering::SeqCst);
    let write = mcp_request(&seed, MCP_URL, MCP_CREDENTIAL);
    let out = propose_action(&h.deps, &seed.agent, write).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(out.reason, "tainted_connector_input");
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_batch_item_whose_connection_needs_reconnect_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.risk
        .needs_reconnect
        .lock()
        .unwrap()
        .insert(common::TOOL_REF.into());
    let batch = ActionBatch {
        actions: vec![seed.request()],
    };
    let out = propose_actions(&h.deps, &seed.agent, batch).await.unwrap();
    let [item] = out.results.as_slice() else {
        panic!("one result per action");
    };
    let Some(ItemResult::Outcome(o)) = item.result.as_ref() else {
        panic!("expected an outcome, got {:?}", item.result);
    };
    assert_eq!(o.outcome(), Outcome::Block);
    assert_eq!(o.reason, "connection_needs_reconnect");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_single_lookup_whose_connection_needs_reconnect_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let failure = ClientError::FailedPrecondition("connection_needs_reconnect".into());
    *h.risk.single_failure.lock().unwrap() = Some(failure);
    let out = propose_action(&h.deps, &seed.agent, seed.request())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "connection_needs_reconnect");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn another_failed_precondition_on_a_single_lookup_fails_closed() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let failure = ClientError::FailedPrecondition("something_else".into());
    *h.risk.single_failure.lock().unwrap() = Some(failure);
    let err = propose_action(&h.deps, &seed.agent, seed.request())
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::Unavailable);
    assert_eq!(err.message(), "dependency_unavailable");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_batch_item_whose_tool_is_paused_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.risk
        .paused
        .lock()
        .unwrap()
        .insert(common::TOOL_REF.into());
    let batch = ActionBatch {
        actions: vec![seed.request()],
    };
    let out = propose_actions(&h.deps, &seed.agent, batch).await.unwrap();
    let [item] = out.results.as_slice() else {
        panic!("one result per action");
    };
    let Some(ItemResult::Outcome(o)) = item.result.as_ref() else {
        panic!("expected an outcome, got {:?}", item.result);
    };
    assert_eq!(o.outcome(), Outcome::Block);
    assert_eq!(o.reason, "tool_paused");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_single_lookup_whose_tool_is_paused_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let failure = ClientError::FailedPrecondition("tool_paused".into());
    *h.risk.single_failure.lock().unwrap() = Some(failure);
    let out = propose_action(&h.deps, &seed.agent, seed.request())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "tool_paused");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_destination_other_than_the_registered_one_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let (h, _risk) = harness(pool);
    let req = mcp_request(&seed, "https://mcp.example.com/other", MCP_CREDENTIAL);
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "mcp_destination_mismatch");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_credential_other_than_the_registered_one_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let (h, _risk) = harness(pool);
    for credential in ["h1", ""] {
        let req = mcp_request(&seed, MCP_URL, credential);
        let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
        assert_eq!(out.outcome(), Outcome::Block, "{credential:?}");
        assert_eq!(out.reason, "mcp_credential_mismatch", "{credential:?}");
    }
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}
