//! `ProposeAction` registry lookups: concurrency and error precedence (DB-gated, fake clients).
mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use common::{connect, FakeRisk, Harness, Seed, DEF_VERSION};
use guard_proto::guard::v1::{
    ActionOutcome, AgentPrincipal, GetAgentPrincipalRequest, GetToolRiskRequest,
    GetToolRisksRequest, GetToolRisksResponse, Grant, GrantMode, ListGrantsRequest,
    ListGrantsResponse, ToolRiskInfo,
};
use policy_guard::api::propose_action;
use policy_guard::clients::{ClientError, Principals, ToolRisk};
use policy_guard::store::Store;
use tonic::Status;

/// Status of an agent that may not act.
const INACTIVE: &str = "paused";
/// Status of an agent that may act.
const ACTIVE: &str = "active";
/// Number of registry lookups one tool call makes.
const LOOKUPS: usize = 3;

/// A lookup that fails for want of the entity.
fn missing() -> ClientError {
    ClientError::NotFound
}

/// A lookup that fails because the dependency is down.
fn down() -> ClientError {
    ClientError::Unavailable("down".into())
}

/// Fake registries answering each of the three lookups as configured, and recording how many
/// lookups were in flight at once.
struct Lookups {
    status: &'static str,
    principal: Option<ClientError>,
    grant: GrantMode,
    grants: Option<ClientError>,
    risk: Option<ClientError>,
    in_flight: AtomicUsize,
    most_in_flight: AtomicUsize,
}

impl Lookups {
    /// All three lookups succeed for an active agent with a `grant` grant on the tool.
    fn ok(grant: GrantMode) -> Self {
        Self {
            status: ACTIVE,
            principal: None,
            grant,
            grants: None,
            risk: None,
            in_flight: AtomicUsize::new(0),
            most_in_flight: AtomicUsize::new(0),
        }
    }

    /// Marks one lookup in flight across one yield to the executor, so concurrent lookups overlap.
    async fn enter(&self) {
        let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.most_in_flight.fetch_max(now, Ordering::SeqCst);
        tokio::task::yield_now().await;
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
    }

    fn answer<T>(failure: Option<&ClientError>, ok: impl FnOnce() -> T) -> Result<T, ClientError> {
        failure.map_or_else(|| Ok(ok()), |e| Err(e.clone()))
    }
}

#[async_trait]
impl Principals for Lookups {
    async fn get_agent_principal(
        &self,
        req: GetAgentPrincipalRequest,
    ) -> Result<AgentPrincipal, ClientError> {
        self.enter().await;
        Self::answer(self.principal.as_ref(), || AgentPrincipal {
            agent_id: req.agent_id,
            user_id: req.user_id,
            status: self.status.into(),
            active_definition_version: DEF_VERSION.to_string(),
            can_delegate_to: vec![],
            handle: String::new(),
        })
    }

    async fn list_grants(&self, _: ListGrantsRequest) -> Result<ListGrantsResponse, ClientError> {
        self.enter().await;
        Self::answer(self.grants.as_ref(), || ListGrantsResponse {
            grants: vec![Grant {
                tool_id: "mail".into(),
                mode: self.grant as i32,
                limits_json: b"{}".to_vec(),
                has_actions: true,
                actions: common::every_test_actions(),
            }],
        })
    }
}

#[async_trait]
impl ToolRisk for Lookups {
    async fn get_tool_risk(&self, req: GetToolRiskRequest) -> Result<ToolRiskInfo, ClientError> {
        self.enter().await;
        if let Some(e) = &self.risk {
            return Err(e.clone());
        }
        FakeRisk::default().get_tool_risk(req).await
    }

    /// The single-proposal path never makes the batch lookup.
    async fn get_tool_risks(
        &self,
        _: GetToolRisksRequest,
    ) -> Result<GetToolRisksResponse, ClientError> {
        Err(ClientError::Invalid)
    }
}

/// `outcome/stage/reason` of a decision, or `code/message` of a failed call.
fn verdict(r: Result<ActionOutcome, Status>) -> String {
    match r {
        Ok(o) => format!("{:?}/{}/{}", o.outcome(), o.stage, o.reason),
        Err(s) => format!("{:?}/{}", s.code(), s.message()),
    }
}

/// Proposes the default tool call against `fakes`; `None` when no database is configured.
async fn propose_with(fakes: Lookups) -> Option<(String, Arc<Lookups>)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let mut h = Harness::new(Store::from_pool(pool));
    let fakes = Arc::new(fakes);
    h.deps.principals = fakes.clone();
    h.deps.tool_risk = fakes.clone();
    let out = propose_action(&h.deps, &seed.agent, seed.request()).await;
    seed.cleanup().await;
    Some((verdict(out), fakes))
}

/// The verdict of a tool call whose lookups fail as given, for an agent of `status`.
async fn failing(
    status: &'static str,
    principal: Option<ClientError>,
    grants: Option<ClientError>,
    risk: Option<ClientError>,
) -> Option<String> {
    let fakes = Lookups {
        status,
        principal,
        grants,
        risk,
        ..Lookups::ok(GrantMode::Allow)
    };
    propose_with(fakes).await.map(|(v, _)| v)
}

#[tokio::test]
async fn inactive_agent_wins_over_a_failing_grants_lookup() {
    for grants in [Some(missing()), Some(down())] {
        let Some(v) = failing(INACTIVE, None, grants, None).await else {
            return;
        };
        assert_eq!(v, "Block/agent/agent_not_active");
    }
}

#[tokio::test]
async fn inactive_agent_wins_over_a_failing_tool_risk_lookup() {
    for risk in [Some(missing()), Some(down())] {
        let Some(v) = failing(INACTIVE, None, None, risk).await else {
            return;
        };
        assert_eq!(v, "Block/agent/agent_not_active");
    }
}

#[tokio::test]
async fn grants_failure_wins_over_a_tool_risk_failure() {
    let Some(v) = failing(ACTIVE, None, Some(missing()), Some(missing())).await else {
        return;
    };
    assert_eq!(v, "Block/dependency/grants_not_found");
    let v = failing(ACTIVE, None, Some(missing()), Some(down()))
        .await
        .unwrap();
    assert_eq!(v, "Block/dependency/grants_not_found");
    let v = failing(ACTIVE, None, Some(down()), Some(missing()))
        .await
        .unwrap();
    assert_eq!(v, "Unavailable/dependency_unavailable");
}

#[tokio::test]
async fn principal_failure_wins_over_later_failures() {
    let Some(v) = failing(ACTIVE, Some(missing()), Some(down()), Some(down())).await else {
        return;
    };
    assert_eq!(v, "Block/dependency/principal_not_found");
    let v = failing(ACTIVE, Some(down()), Some(missing()), Some(missing()))
        .await
        .unwrap();
    assert_eq!(v, "Unavailable/dependency_unavailable");
}

#[tokio::test]
async fn successful_lookups_decide_allow_ask_and_block_as_before() {
    let cases = [
        (GrantMode::Allow, "Allow/grant/grant_allow"),
        (GrantMode::Approve, "Ask/hard_rules/grant_requires_approval"),
        (GrantMode::Deny, "Block/hard_rules/grant_denied"),
    ];
    for (grant, expected) in cases {
        let Some((v, _)) = propose_with(Lookups::ok(grant)).await else {
            return;
        };
        assert_eq!(v, expected);
    }
}

#[tokio::test]
async fn the_three_lookups_are_in_flight_together() {
    let Some((v, fakes)) = propose_with(Lookups::ok(GrantMode::Allow)).await else {
        return;
    };
    assert_eq!(v, "Allow/grant/grant_allow");
    assert_eq!(fakes.most_in_flight.load(Ordering::SeqCst), LOOKUPS);
}
