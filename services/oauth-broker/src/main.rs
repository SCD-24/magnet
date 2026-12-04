//! OAuth Broker binary: health endpoint plus the mTLS `ConnectionCredentials` and `OAuthFlow`
//! gRPC servers, and the periodic access-token refresh.

// `tonic::Status` is the error type fixed by the generated service trait.
#![allow(clippy::result_large_err)]

mod grpc;
mod oauth;
mod provider;
mod refresh;
mod registry;
mod state;
mod token;
mod vault;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Instant, SystemTime};

use guard_proto::oauth::v1::o_auth_flow_server::OAuthFlowServer;
use service_kit::mtls::MtlsConfig;

use crate::grpc::Broker;
use crate::oauth::{Backends, Flow, WriteFlag};
use crate::provider::{BoxError, FlowConfig};
use crate::refresh::{Refresher, RegistryStatus, VaultSource, WallClock};
use crate::state::Clock;
use crate::token::{HttpTokenExchange, HttpTokenRefresher};
use crate::vault::{CredentialVault, VaultStore};

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "oauth-broker";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4220;
/// Default gRPC port.
const DEFAULT_GRPC_PORT: u16 = 4221;
/// Prefix of the `<PREFIX>_TLS_CERT` / `_KEY` / `_BUNDLE` variables.
const TLS_ENV_PREFIX: &str = "OAUTH";

#[tokio::main]
async fn main() -> Result<(), BoxError> {
    // First: every TLS config below, and tonic, take the process default provider.
    service_kit::tls_provider::install_default()?;
    service_kit::init_tracing_from_env(SERVICE_NAME);
    let port = service_kit::env_or("PORT", DEFAULT_PORT);
    let health = tokio::spawn(service_kit::serve(
        SocketAddr::from(([0, 0, 0, 0], port)),
        service_kit::health_router(SERVICE_NAME),
        service_kit::shutdown_signal(),
    ));
    if let Some(vault) = VaultStore::from_env() {
        serve_grpc(vault).await?;
    } else {
        tracing::warn!(
            "VAULT_ADDR or VAULT_TOKEN is unset; the ConnectionCredentials gRPC server is disabled"
        );
    }
    health.await??;
    Ok(())
}

/// The refresher over the vault's refresh records and the providers' token endpoints.
fn refresher(
    config: &FlowConfig,
    vault: &Arc<VaultStore>,
    registry: Arc<dyn RegistryStatus>,
    wall: WallClock,
) -> Result<Refresher, BoxError> {
    let source = VaultSource::new(vault.clone(), vault.clone(), &config.providers);
    let tokens = HttpTokenRefresher::new(config.providers.clone())?;
    Ok(Refresher::new(
        Arc::new(source),
        Arc::new(tokens),
        registry,
        wall,
    ))
}

/// The `OAuthFlow` server and the refresher, or `None` when their settings are unset.
fn oauth_flow(
    vault: &Arc<VaultStore>,
    tls: &MtlsConfig,
) -> Result<Option<(OAuthFlowServer<Flow>, Refresher)>, BoxError> {
    let env = |k: &str| std::env::var(k).ok();
    let Some(config) = FlowConfig::from_env(&env)? else {
        tracing::warn!(
            "OAUTH_REDIRECT_URI or OAUTH_CONNECTORS_DIR is unset; OAuthFlow is disabled"
        );
        return Ok(None);
    };
    let Some(registry) = registry::from_env(&env, tls)? else {
        return Ok(None);
    };
    let registry = Arc::new(registry);
    let write_flag: Arc<dyn WriteFlag> = registry.clone();
    let registry: Arc<dyn RegistryStatus> = registry;
    let wall: WallClock = Arc::new(SystemTime::now);
    let refresher = refresher(&config, vault, registry.clone(), wall.clone())?;
    let flow = flow(config, vault, (registry, write_flag), wall)?;
    Ok(Some((flow, refresher)))
}

/// The `OAuthFlow` server over the vault, the token endpoints and the registry.
fn flow(
    config: FlowConfig,
    vault: &Arc<VaultStore>,
    (registry, write_flag): (Arc<dyn RegistryStatus>, Arc<dyn WriteFlag>),
    wall: WallClock,
) -> Result<OAuthFlowServer<Flow>, BoxError> {
    let exchange = Arc::new(HttpTokenExchange::new()?);
    let (creds, refresh) = (vault.clone(), vault.clone());
    let backends = Backends {
        exchange,
        creds,
        refresh,
        registry,
        write_flag,
    };
    let clock: Clock = Arc::new(Instant::now);
    Ok(Flow::new(config, backends, clock, wall).into_server())
}

/// Serves `ConnectionCredentials` and `OAuthFlow` over mTLS, and refreshes tokens, until shutdown.
async fn serve_grpc(vault: VaultStore) -> Result<(), BoxError> {
    let tls = MtlsConfig::from_env(TLS_ENV_PREFIX)?;
    let grpc_port = service_kit::env_or("GRPC_PORT", DEFAULT_GRPC_PORT);
    // The per-service token has a finite TTL (#819); the handle keeps it renewed until this returns.
    let _renewal = vault.spawn_renewal();
    let vault = Arc::new(vault);
    let (flow, refresher) = oauth_flow(&vault, &tls)?.unzip();
    let refresh = refresher.map(|r| {
        tokio::spawn(registry::run_refresh_loop(
            r,
            service_kit::shutdown_signal(),
        ))
    });
    let creds: Arc<dyn CredentialVault> = vault;
    tonic::transport::Server::builder()
        .tls_config(tls.server_tls())?
        .add_service(Broker::new(creds).into_server())
        .add_optional_service(flow)
        .serve_with_shutdown(
            SocketAddr::from(([0, 0, 0, 0], grpc_port)),
            service_kit::shutdown_signal(),
        )
        .await?;
    if let Some(task) = refresh {
        task.await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    #[tokio::test]
    async fn healthz_ok() {
        let res = service_kit::health_router(SERVICE_NAME)
            .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }
}
