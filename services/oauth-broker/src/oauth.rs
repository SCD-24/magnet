//! The `OAuthFlow` gRPC service: authorization code flow with PKCE (S256) and single-use state,
//! refresh records kept for token refresh, and revocation.

// `tonic::Status` is the error type fixed by the generated service trait.
#![allow(clippy::result_large_err)]

use std::fmt;
use std::sync::Arc;

use guard_proto::oauth::v1::o_auth_flow_server::{OAuthFlow, OAuthFlowServer};
use guard_proto::oauth::v1::{
    OAuthFlowCompleteAuthorizationRequest, OAuthFlowCompleteAuthorizationResponse,
    OAuthFlowRevokeRequest, OAuthFlowRevokeResponse, OAuthFlowStartAuthorizationRequest,
    OAuthFlowStartAuthorizationResponse,
};
use tonic::{Request, Response, Status};

use crate::grpc::{authorize, ids, is_key, vault_status};
use crate::provider::{FlowConfig, Provider};
use crate::refresh::{Refreshed, RegistryStatus, WallClock};
use crate::state::{random_token, s256_challenge, Clock, Pending, StateStore};
use crate::token::TokenExchange;
use crate::vault::{safe_id, ApiKeyRecord, CredentialVault, RefreshRecord, RefreshStore, Secret};

/// Header and scheme the Egress Proxy attaches the access token with.
const TOKEN_HEADER: &str = "Authorization";
const TOKEN_SCHEME: &str = "Bearer";
pub const NOT_CONFIGURED: &str = "listed_connector_not_configured";
/// Registry `SetConnectionStatus` value of a revoked connection.
pub const REVOKED: &str = "revoked";
/// Revoke removed the tokens but the registry status was not set; Revoke can be retried.
const STATUS_NOT_SET: &str = "connection_status_not_set";

/// Validates a completion before its `state` is consumed. Errors never echo the code.
fn validate_complete(req: &OAuthFlowCompleteAuthorizationRequest) -> Result<(), Status> {
    if !safe_id(&req.user_id) {
        return Err(Status::invalid_argument("user_id is not a valid id"));
    }
    if !is_key(&req.code) {
        return Err(Status::invalid_argument("code is not a valid code"));
    }
    Ok(())
}

/// The record the Egress Proxy attaches `token` with, pinned to `host`.
pub fn bearer_record(token: &Secret, host: &str) -> ApiKeyRecord {
    ApiKeyRecord {
        header: TOKEN_HEADER.into(),
        value: format!("{TOKEN_SCHEME} {}", token.expose()),
        host: host.into(),
    }
}

/// The tool registry's `ToolAdmin.SetConnectionWriteEnabled`.
#[tonic::async_trait]
pub trait WriteFlag: Send + Sync {
    /// Turns write tools on or off for connection `connection_id` of `user_id`.
    async fn set_write_enabled(
        &self,
        user_id: &str,
        connection_id: &str,
        enabled: bool,
    ) -> Result<(), Status>;
}

/// What the flow talks to: token endpoint, credential and refresh stores, tool registry.
pub struct Backends {
    pub exchange: Arc<dyn TokenExchange>,
    pub creds: Arc<dyn CredentialVault>,
    pub refresh: Arc<dyn RefreshStore>,
    pub registry: Arc<dyn RegistryStatus>,
    pub write_flag: Arc<dyn WriteFlag>,
}

/// The `OAuthFlow` service implementation.
pub struct Flow {
    config: FlowConfig,
    states: StateStore,
    backends: Backends,
    wall: WallClock,
}

impl fmt::Debug for Flow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Flow")
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl Flow {
    /// Creates the service; `clock` times `state`, `wall` dates token expiry.
    #[must_use]
    pub fn new(config: FlowConfig, backends: Backends, clock: Clock, wall: WallClock) -> Self {
        let states = StateStore::new(clock);
        Self {
            config,
            states,
            backends,
            wall,
        }
    }

    /// Wraps the service for a tonic server.
    #[must_use]
    pub fn into_server(self) -> OAuthFlowServer<Self> {
        OAuthFlowServer::new(self)
    }

    fn provider(&self, listed_id: &str) -> Result<&Provider, Status> {
        let found = self.config.providers.get(listed_id);
        found.ok_or_else(|| Status::failed_precondition(NOT_CONFIGURED))
    }

    fn start(&self, req: OAuthFlowStartAuthorizationRequest) -> Result<String, Status> {
        ids(&req.user_id, &req.connection_id)?;
        let p = self.provider(&req.listed_id)?;
        let verifier = Secret(random_token());
        let challenge = s256_challenge(verifier.expose());
        let (user_id, connection_id) = (req.user_id.clone(), req.connection_id.clone());
        let pending = Pending {
            user_id,
            connection_id,
            listed_id: req.listed_id,
            write: req.write,
            verifier,
        };
        let state = self.states.issue(pending)?;
        let (user_id, connection_id, write) = (&req.user_id, &req.connection_id, req.write);
        tracing::info!(%user_id, %connection_id, write, "oauth authorization started");
        let redirect = &self.config.redirect_uri;
        Ok(p.authorize_url(redirect, &state, &challenge, write))
    }

    /// Stores the access and refresh tokens, then enables write tools when write was asked for.
    /// A registry failure is returned and the connection stays read-only.
    async fn complete(
        &self,
        req: OAuthFlowCompleteAuthorizationRequest,
    ) -> Result<OAuthFlowCompleteAuthorizationResponse, Status> {
        validate_complete(&req)?;
        let pending = self.states.take(&req.state, &req.user_id)?;
        let p = self.provider(&pending.listed_id)?;
        let (code, redirect) = (Secret(req.code), &self.config.redirect_uri);
        let exchange = &self.backends.exchange;
        let tokens = exchange.exchange(p, redirect, &code, &pending.verifier);
        let tokens = tokens.await?;
        let record = bearer_record(&tokens.access_token, &p.host);
        let (user_id, connection_id) = (&pending.user_id, &pending.connection_id);
        let creds = &self.backends.creds;
        let stored = creds.put(user_id, connection_id, &record).await;
        stored.map_err(vault_status)?;
        self.keep_refresh(&pending, tokens).await?;
        if pending.write {
            let flag = &self.backends.write_flag;
            flag.set_write_enabled(user_id, connection_id, true).await?;
        }
        let host = &record.host;
        tracing::info!(%user_id, %connection_id, %host, "oauth access token stored");
        Ok(OAuthFlowCompleteAuthorizationResponse {
            connection_id: pending.connection_id,
            listed_id: pending.listed_id,
            write: pending.write,
        })
    }

    /// Stores the refresh token with its expiry, or removes an old one when none was granted.
    async fn keep_refresh(&self, pending: &Pending, tokens: Refreshed) -> Result<(), Status> {
        let (uid, conn, store) = (
            &pending.user_id,
            &pending.connection_id,
            &self.backends.refresh,
        );
        let Some(refresh_token) = tokens.refresh_token else {
            return store.delete_refresh(uid, conn).await.map_err(vault_status);
        };
        let expires_at = tokens.expires_in.and_then(|d| (self.wall)().checked_add(d));
        let record = RefreshRecord::new(pending.listed_id.clone(), refresh_token, expires_at);
        store
            .put_refresh(uid, conn, &record)
            .await
            .map_err(vault_status)
    }

    /// Removes both records, then marks the connection revoked. A registry failure after the
    /// deletion is returned; a retried Revoke deletes nothing new and sets the status again.
    async fn revoke_connection(&self, req: OAuthFlowRevokeRequest) -> Result<(), Status> {
        ids(&req.user_id, &req.connection_id)?;
        let (user_id, connection_id, b) = (&req.user_id, &req.connection_id, &self.backends);
        let dropped = b.refresh.delete_refresh(user_id, connection_id).await;
        dropped.map_err(vault_status)?;
        b.creds
            .delete(user_id, connection_id)
            .await
            .map_err(vault_status)?;
        let set = b.registry.set_status(user_id, connection_id, REVOKED).await;
        set.map_err(|s| {
            tracing::error!(%user_id, %connection_id, code = ?s.code(), "revoked status not set");
            Status::new(s.code(), STATUS_NOT_SET)
        })?;
        tracing::info!(%user_id, %connection_id, "oauth connection revoked");
        Ok(())
    }
}

#[tonic::async_trait]
impl OAuthFlow for Flow {
    async fn start_authorization(
        &self,
        request: Request<OAuthFlowStartAuthorizationRequest>,
    ) -> Result<Response<OAuthFlowStartAuthorizationResponse>, Status> {
        authorize(&request)?;
        let authorize_url = self.start(request.into_inner())?;
        Ok(Response::new(OAuthFlowStartAuthorizationResponse {
            authorize_url,
        }))
    }

    async fn complete_authorization(
        &self,
        request: Request<OAuthFlowCompleteAuthorizationRequest>,
    ) -> Result<Response<OAuthFlowCompleteAuthorizationResponse>, Status> {
        authorize(&request)?;
        let done = self.complete(request.into_inner()).await?;
        Ok(Response::new(done))
    }

    async fn revoke(
        &self,
        request: Request<OAuthFlowRevokeRequest>,
    ) -> Result<Response<OAuthFlowRevokeResponse>, Status> {
        authorize(&request)?;
        self.revoke_connection(request.into_inner()).await?;
        Ok(Response::new(OAuthFlowRevokeResponse {}))
    }
}

#[cfg(test)]
#[path = "oauth_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "oauth_revoke_tests.rs"]
mod revoke_tests;
