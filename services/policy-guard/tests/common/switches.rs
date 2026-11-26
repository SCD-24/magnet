//! The gate switch tests' fixture: the RPCs under the fixture user's token, and audit reads.
#![allow(clippy::result_large_err)]

use guard_proto::guard::v1::{
    GetGateSwitchesRequest, GetGateSwitchesResponse, SetAgentOverrideRequest,
    SetAgentSkipAllRequest, SetSkipAllRequest,
};
use policy_guard::api::{get_gate_switches, set_agent_override, set_agent_skip_all, set_skip_all};
use serde_json::Value;
use tonic::Status;

use super::gate::{Fixture, STEP_UP_TOKEN};

impl Fixture {
    pub async fn set_skip_all(&self, token: &str, enabled: bool) -> Result<bool, Status> {
        let req = SetSkipAllRequest {
            user_oidc_token: token.into(),
            enabled,
        };
        let out = set_skip_all(&self.h.deps, req).await?;
        Ok(out.enabled)
    }

    pub async fn set_override(
        &self,
        token: &str,
        agent: &str,
        enabled: bool,
    ) -> Result<bool, Status> {
        let req = SetAgentOverrideRequest {
            user_oidc_token: token.into(),
            agent_id: agent.into(),
            enabled,
        };
        let out = set_agent_override(&self.h.deps, req).await?;
        Ok(out.enabled)
    }

    pub async fn set_agent_skip_all(
        &self,
        token: &str,
        agent: &str,
        enabled: bool,
    ) -> Result<bool, Status> {
        let req = SetAgentSkipAllRequest {
            user_oidc_token: token.into(),
            agent_id: agent.into(),
            enabled,
        };
        let out = set_agent_skip_all(&self.h.deps, req).await?;
        Ok(out.enabled)
    }

    /// Skip-all on, by the fixture user with a step-up.
    pub async fn skip_all_on(&self) {
        assert!(self.set_skip_all(STEP_UP_TOKEN, true).await.unwrap());
    }

    /// The override of the fixture's agent on, by the fixture user with a step-up.
    pub async fn override_on(&self) {
        let agent = self.seed.agent.clone();
        assert!(self
            .set_override(STEP_UP_TOKEN, &agent, true)
            .await
            .unwrap());
    }

    /// The skip-all of the fixture's agent on, by the fixture user with a step-up.
    pub async fn agent_skip_all_on(&self) {
        let agent = self.seed.agent.clone();
        let on = self.set_agent_skip_all(STEP_UP_TOKEN, &agent, true).await;
        assert!(on.unwrap());
    }

    pub async fn switches(&self, token: &str) -> Result<GetGateSwitchesResponse, Status> {
        let req = GetGateSwitchesRequest {
            user_oidc_token: token.into(),
        };
        get_gate_switches(&self.h.deps, req).await
    }

    /// `(outcome, stage, reason)` of the decision recorded for `decision_id`.
    pub async fn decision_row(&self, decision_id: &str) -> (String, String, String) {
        let mut tx = self.seed.tx().await;
        let row = sqlx::query_as(
            "SELECT outcome, stage, reason FROM policy.policy_decision WHERE id = $1::text",
        )
        .bind(decision_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        row
    }

    /// The `policy.decision` event's reason for `decision_id`.
    pub async fn decision_event_reason(&self, decision_id: &str) -> String {
        let mut tx = self.seed.tx().await;
        let (reason,): (String,) = sqlx::query_as(
            "SELECT payload->>'reason' FROM event_log.event \
             WHERE type = 'policy.decision' AND payload->>'decision_id' = $1",
        )
        .bind(decision_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        reason
    }

    /// The payloads of the user's `event_type` events, oldest first, with their agent id column.
    pub async fn switch_events(&self, event_type: &str) -> Vec<(Option<String>, Value)> {
        let mut tx = self.seed.tx().await;
        let rows = sqlx::query_as(
            "SELECT agent_id::text, payload FROM event_log.event \
             WHERE type = $1 ORDER BY id",
        )
        .bind(event_type)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        rows
    }
}
