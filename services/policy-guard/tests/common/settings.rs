//! The destination settings tests' fixture: the RPCs under the fixture user's token, and the same
//! RPCs over a client, for the caller checks.
#![allow(clippy::result_large_err)]

use guard_proto::guard::v1::policy_guard_client::PolicyGuardClient;
use guard_proto::guard::v1::{
    AddDestinationAllowRequest, AddDestinationBundleRequest, DestinationAllow, DestinationBundle,
    EditDestinationBundleRequest, GrantRunDestinationsRequest, GrantRunDestinationsResponse,
    ListDestinationAllowRequest, ListDestinationBundlesRequest, RemoveDestinationAllowRequest,
    RemoveDestinationBundleRequest, SetDestinationBundleAllowedRequest,
};
use policy_guard::api::{
    add_destination_allow, add_destination_bundle, edit_destination_bundle, grant_run_destinations,
    list_destination_allow, list_destination_bundles, remove_destination_allow,
    remove_destination_bundle, set_destination_bundle_allowed,
};
use serde_json::Value;
use tonic::transport::Channel;
use tonic::Status;

use super::gate::{Fixture, STEP_UP_TOKEN, TOKEN};
use super::new_id;

impl Fixture {
    /// An entry added with a step-up, which an all-agent entry (empty `agent`) needs.
    pub async fn allow(&self, agent: &str, host: &str) -> Result<DestinationAllow, Status> {
        self.allow_as(STEP_UP_TOKEN, agent, host).await
    }

    pub async fn allow_as(
        &self,
        token: &str,
        agent: &str,
        host: &str,
    ) -> Result<DestinationAllow, Status> {
        let req = AddDestinationAllowRequest {
            user_oidc_token: token.into(),
            agent_id: agent.into(),
            host: host.into(),
        };
        add_destination_allow(&self.h.deps, req).await
    }

    pub async fn allowed(&self) -> Vec<DestinationAllow> {
        let req = ListDestinationAllowRequest {
            user_oidc_token: TOKEN.into(),
        };
        let out = list_destination_allow(&self.h.deps, req).await.unwrap();
        out.entries
    }

    pub async fn disallow(&self, id: &str) -> Result<(), Status> {
        let req = RemoveDestinationAllowRequest {
            user_oidc_token: TOKEN.into(),
            id: id.into(),
        };
        remove_destination_allow(&self.h.deps, req)
            .await
            .map(|_| ())
    }

    pub async fn add_bundle(
        &self,
        name: &str,
        hosts: &[&str],
    ) -> Result<DestinationBundle, Status> {
        let req = AddDestinationBundleRequest {
            user_oidc_token: TOKEN.into(),
            name: name.into(),
            hosts: hosts.iter().map(|h| (*h).to_string()).collect(),
        };
        add_destination_bundle(&self.h.deps, req).await
    }

    /// An edit with a step-up, which an allowed bundle gaining a host needs.
    pub async fn edit_bundle(
        &self,
        id: &str,
        name: &str,
        hosts: &[&str],
    ) -> Result<DestinationBundle, Status> {
        self.edit_bundle_as(STEP_UP_TOKEN, id, name, hosts).await
    }

    pub async fn edit_bundle_as(
        &self,
        token: &str,
        id: &str,
        name: &str,
        hosts: &[&str],
    ) -> Result<DestinationBundle, Status> {
        let req = EditDestinationBundleRequest {
            user_oidc_token: token.into(),
            id: id.into(),
            name: name.into(),
            hosts: hosts.iter().map(|h| (*h).to_string()).collect(),
        };
        edit_destination_bundle(&self.h.deps, req).await
    }

    pub async fn bundles(&self) -> Vec<DestinationBundle> {
        let req = ListDestinationBundlesRequest {
            user_oidc_token: TOKEN.into(),
        };
        let out = list_destination_bundles(&self.h.deps, req).await.unwrap();
        out.bundles
    }

    pub async fn remove_bundle(&self, id: &str) -> Result<(), Status> {
        let req = RemoveDestinationBundleRequest {
            user_oidc_token: TOKEN.into(),
            id: id.into(),
        };
        remove_destination_bundle(&self.h.deps, req)
            .await
            .map(|_| ())
    }

    /// Turns a bundle on or off with a step-up, which turning it on needs.
    pub async fn set_bundle_allowed(
        &self,
        id: &str,
        allowed: bool,
    ) -> Result<DestinationBundle, Status> {
        self.set_bundle_allowed_as(STEP_UP_TOKEN, id, allowed).await
    }

    pub async fn set_bundle_allowed_as(
        &self,
        token: &str,
        id: &str,
        allowed: bool,
    ) -> Result<DestinationBundle, Status> {
        let req = SetDestinationBundleAllowedRequest {
            user_oidc_token: token.into(),
            id: id.into(),
            allowed,
        };
        set_destination_bundle_allowed(&self.h.deps, req).await
    }

    pub async fn preflight(
        &self,
        task: &str,
        hosts: &[&str],
    ) -> Result<GrantRunDestinationsResponse, Status> {
        let req = GrantRunDestinationsRequest {
            user_oidc_token: TOKEN.into(),
            task_id: task.into(),
            hosts: hosts.iter().map(|h| (*h).to_string()).collect(),
        };
        grant_run_destinations(&self.h.deps, req).await
    }

    /// `(agent_id, task_id, payload)` of each event of `event_type`, oldest first.
    pub async fn events_of(
        &self,
        event_type: &str,
    ) -> Vec<(Option<String>, Option<String>, Value)> {
        let mut tx = self.seed.tx().await;
        let rows = sqlx::query_as(
            "SELECT agent_id::text, task_id::text, payload FROM event_log.event \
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

async fn allow_refusals(c: &mut PolicyGuardClient<Channel>, token: &str) -> Vec<Status> {
    let user_oidc_token = token.to_string();
    let t = || user_oidc_token.clone();
    let list = ListDestinationAllowRequest {
        user_oidc_token: t(),
    };
    let add = AddDestinationAllowRequest {
        user_oidc_token: t(),
        agent_id: String::new(),
        host: "a.example.com".into(),
    };
    let remove = RemoveDestinationAllowRequest {
        user_oidc_token: t(),
        id: new_id(),
    };
    vec![
        c.list_destination_allow(list).await.unwrap_err(),
        c.add_destination_allow(add).await.unwrap_err(),
        c.remove_destination_allow(remove).await.unwrap_err(),
    ]
}

async fn bundle_write_refusals(c: &mut PolicyGuardClient<Channel>, token: &str) -> Vec<Status> {
    let user_oidc_token = token.to_string();
    let t = || user_oidc_token.clone();
    let hosts = vec!["a.example.com".to_string()];
    let add = AddDestinationBundleRequest {
        user_oidc_token: t(),
        name: "n".into(),
        hosts: hosts.clone(),
    };
    let edit = EditDestinationBundleRequest {
        user_oidc_token: t(),
        id: new_id(),
        name: "n".into(),
        hosts,
    };
    vec![
        c.add_destination_bundle(add).await.unwrap_err(),
        c.edit_destination_bundle(edit).await.unwrap_err(),
    ]
}

async fn bundle_state_refusals(c: &mut PolicyGuardClient<Channel>, token: &str) -> Vec<Status> {
    let user_oidc_token = token.to_string();
    let t = || user_oidc_token.clone();
    let list = ListDestinationBundlesRequest {
        user_oidc_token: t(),
    };
    let remove = RemoveDestinationBundleRequest {
        user_oidc_token: t(),
        id: new_id(),
    };
    let allowed = SetDestinationBundleAllowedRequest {
        user_oidc_token: t(),
        id: new_id(),
        allowed: true,
    };
    vec![
        c.list_destination_bundles(list).await.unwrap_err(),
        c.remove_destination_bundle(remove).await.unwrap_err(),
        c.set_destination_bundle_allowed(allowed).await.unwrap_err(),
    ]
}

/// The refusal of each destination settings RPC over `c`, each carrying `token`.
pub async fn settings_refusals(c: &mut PolicyGuardClient<Channel>, token: &str) -> Vec<Status> {
    let mut all = allow_refusals(c, token).await;
    all.extend(bundle_write_refusals(c, token).await);
    all.extend(bundle_state_refusals(c, token).await);
    let grant = GrantRunDestinationsRequest {
        user_oidc_token: token.to_string(),
        task_id: new_id(),
        hosts: vec!["a.example.com".to_string()],
    };
    all.push(c.grant_run_destinations(grant).await.unwrap_err());
    all
}
