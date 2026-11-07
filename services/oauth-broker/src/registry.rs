//! The tool registry's `ToolAdmin.SetConnectionStatus` over mTLS, and the periodic refresh loop.

use std::future::Future;
use std::time::Duration;

use guard_proto::registry::v1::tool_admin_client::ToolAdminClient;
use guard_proto::registry::v1::{SetConnectionWriteEnabledRequest, SetToolConnectionStatusRequest};
use reqwest::Url;
use service_kit::mtls::MtlsConfig;
use tokio::time::MissedTickBehavior;
use tonic::transport::{Channel, Endpoint};
use tonic::Status;

use crate::oauth::WriteFlag;
use crate::provider::{BoxError, Env};
use crate::refresh::{PassReport, Refresher, RegistryStatus};

/// gRPC URL of the tool registry; its host is the TLS server name.
pub const TOOL_REGISTRY_URL_ENV: &str = "TOOL_REGISTRY_URL";
/// Time between refresh passes: 1 minute, well inside the refresh leeway.
pub const REFRESH_INTERVAL: Duration = Duration::from_mins(1);
/// Timeout for connecting to the registry.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Timeout for one registry RPC.
const RPC_TIMEOUT: Duration = Duration::from_secs(10);
/// Scheme the registry URL must use, so the channel always runs TLS.
const HTTPS: &str = "https";

/// [`RegistryStatus`] over the registry's `ToolAdmin` client.
#[derive(Debug, Clone)]
pub struct ToolAdminRegistry {
    client: ToolAdminClient<Channel>,
}

/// The TLS server name of `url`: its host. Only `https` URLs are accepted.
fn server_name(url: &str) -> Result<String, BoxError> {
    let parsed = Url::parse(url)?;
    match (parsed.scheme(), parsed.host_str()) {
        (HTTPS, Some(host)) => Ok(host.to_owned()),
        _ => Err(format!("{TOOL_REGISTRY_URL_ENV} must be an https URL with a host").into()),
    }
}

impl ToolAdminRegistry {
    /// A lazy mTLS channel to `url`, presenting the broker's certificate.
    pub fn connect(url: String, tls: &MtlsConfig) -> Result<Self, BoxError> {
        let tls = tls.client_tls(&server_name(&url)?);
        let endpoint = Endpoint::from_shared(url)?
            .tls_config(tls)?
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(RPC_TIMEOUT);
        let client = ToolAdminClient::new(endpoint.connect_lazy());
        Ok(Self { client })
    }
}

/// The registry client named by `TOOL_REGISTRY_URL`; `None`, with a warning, when it is unset.
pub fn from_env(env: Env<'_>, tls: &MtlsConfig) -> Result<Option<ToolAdminRegistry>, BoxError> {
    let Some(url) = env(TOOL_REGISTRY_URL_ENV) else {
        tracing::warn!("TOOL_REGISTRY_URL is unset; OAuthFlow and token refresh are disabled");
        return Ok(None);
    };
    Ok(Some(ToolAdminRegistry::connect(url, tls)?))
}

#[tonic::async_trait]
impl RegistryStatus for ToolAdminRegistry {
    async fn set_status(
        &self,
        user_id: &str,
        connection_id: &str,
        status: &str,
    ) -> Result<(), Status> {
        let req = SetToolConnectionStatusRequest {
            user_id: user_id.into(),
            connection_id: connection_id.into(),
            status: status.into(),
        };
        self.client.clone().set_connection_status(req).await?;
        Ok(())
    }
}

#[tonic::async_trait]
impl WriteFlag for ToolAdminRegistry {
    async fn set_write_enabled(
        &self,
        user_id: &str,
        connection_id: &str,
        enabled: bool,
    ) -> Result<(), Status> {
        let req = SetConnectionWriteEnabledRequest {
            user_id: user_id.into(),
            connection_id: connection_id.into(),
            write_enabled: enabled,
        };
        self.client
            .clone()
            .set_connection_write_enabled(req)
            .await?;
        Ok(())
    }
}

/// Runs a refresh pass every [`REFRESH_INTERVAL`], the first at once, until `shutdown` resolves.
pub async fn run_refresh_loop(refresher: Refresher, shutdown: impl Future<Output = ()>) {
    let mut tick = tokio::time::interval(REFRESH_INTERVAL);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            () = &mut shutdown => break,
            _ = tick.tick() => log_pass(refresher.run_pass().await),
        }
    }
    tracing::info!("refresh loop stopped");
}

fn log_pass(r: PassReport) {
    if r != PassReport::default() {
        let (refreshed, marked, deferred) = (r.refreshed, r.marked_needs_reconnect, r.deferred);
        let (discarded, failed) = (r.discarded, r.failed);
        tracing::info!(
            refreshed,
            marked,
            deferred,
            discarded,
            failed,
            "refresh pass done"
        );
    }
}

#[cfg(test)]
mod tests {
    use std::convert::Infallible;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::SystemTime;

    use axum::body::Body;
    use axum::http::Request;
    use guard_proto::registry::v1::ToolConnection;
    use tokio::net::TcpListener;
    use tonic::codec::ProstCodec;
    use tonic::server::{Grpc, UnaryService};
    use tonic::Code;

    use super::*;
    use crate::refresh::{
        RefreshError, RefreshSource, Refreshed, Saved, TokenRefresher, Tracked, NEEDS_RECONNECT,
    };
    use crate::vault::Secret;

    /// Counts the passes; tracks nothing.
    #[derive(Default)]
    struct Passes(AtomicU32);

    #[tonic::async_trait]
    impl RefreshSource for Passes {
        async fn list(&self) -> Result<Vec<Tracked>, Status> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
        }

        async fn save(
            &self,
            _: &Tracked,
            _: &Refreshed,
            _: Option<SystemTime>,
        ) -> Result<Saved, Status> {
            Ok(Saved::Stored)
        }

        async fn forget(&self, _: &Tracked) -> Result<(), Status> {
            Ok(())
        }
    }

    #[tonic::async_trait]
    impl TokenRefresher for Passes {
        async fn refresh(&self, _: &str, _: &Secret) -> Result<Refreshed, RefreshError> {
            Err(RefreshError::Unavailable)
        }
    }

    #[tonic::async_trait]
    impl RegistryStatus for Passes {
        async fn set_status(&self, _: &str, _: &str, _: &str) -> Result<(), Status> {
            Ok(())
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_loop_runs_a_pass_each_interval_and_stops_on_shutdown() {
        let passes = Arc::new(Passes::default());
        let clock = Arc::new(SystemTime::now);
        let refresher = Refresher::new(passes.clone(), passes.clone(), passes.clone(), clock);
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(run_refresh_loop(refresher, async {
            let _ = stopped.await;
        }));
        tokio::time::sleep(REFRESH_INTERVAL * 2 + Duration::from_secs(1)).await;
        assert_eq!(passes.0.load(Ordering::SeqCst), 3);
        stop.send(()).unwrap();
        task.await.unwrap();
        tokio::time::sleep(REFRESH_INTERVAL * 2).await;
        assert_eq!(passes.0.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn an_unset_registry_url_turns_the_flow_off_and_the_url_must_be_https() {
        let tls = MtlsConfig::from_pems(String::new(), String::new(), String::new());
        assert!(from_env(&|_| None, &tls).unwrap().is_none());
        let http = |_: &str| Some("http://tool-mcp-registry:4311".to_owned());
        assert!(from_env(&http, &tls).is_err());
        let name = server_name("https://tool-mcp-registry:4311").unwrap();
        assert_eq!(name, "tool-mcp-registry");
        assert!(server_name("not a url").is_err());
    }

    /// Route of `ToolAdmin.SetConnectionStatus`.
    const SET_STATUS_PATH: &str = "/registry.v1.ToolAdmin/SetConnectionStatus";

    type Answer = Result<tonic::Response<ToolConnection>, Status>;

    /// A fake registry's `SetConnectionStatus`: records each request, answers `refuse` or OK.
    #[derive(Clone, Default)]
    struct FakeSetStatus {
        seen: Arc<Mutex<Vec<SetToolConnectionStatusRequest>>>,
        refuse: Option<Code>,
    }

    impl UnaryService<SetToolConnectionStatusRequest> for FakeSetStatus {
        type Response = ToolConnection;
        type Future = Pin<Box<dyn Future<Output = Answer> + Send>>;

        fn call(&mut self, req: tonic::Request<SetToolConnectionStatusRequest>) -> Self::Future {
            self.seen.lock().unwrap().push(req.into_inner());
            let answer = match self.refuse {
                Some(code) => Err(Status::new(code, "refused")),
                None => Ok(tonic::Response::new(ToolConnection::default())),
            };
            Box::pin(async move { answer })
        }
    }

    /// Serves `fake` as a plaintext gRPC server on a local port; a registry client for it.
    async fn fake_registry(fake: FakeSetStatus) -> ToolAdminRegistry {
        let rpc = tower::service_fn(move |req: Request<Body>| {
            let fake = fake.clone();
            async move {
                let mut grpc = Grpc::new(ProstCodec::<ToolConnection, _>::default());
                Ok::<_, Infallible>(grpc.unary(fake, req).await)
            }
        });
        let app = axum::Router::new().route_service(SET_STATUS_PATH, rpc);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        let endpoint = Endpoint::from_shared(format!("http://{addr}")).unwrap();
        let client = ToolAdminClient::new(endpoint.connect_lazy());
        ToolAdminRegistry { client }
    }

    #[tokio::test]
    async fn set_status_sends_the_connection_and_status_and_returns_a_refusal() {
        let fake = FakeSetStatus::default();
        let registry = fake_registry(fake.clone()).await;
        registry
            .set_status("u1", "c1", NEEDS_RECONNECT)
            .await
            .unwrap();
        let want = SetToolConnectionStatusRequest {
            user_id: "u1".into(),
            connection_id: "c1".into(),
            status: NEEDS_RECONNECT.into(),
        };
        assert_eq!(*fake.seen.lock().unwrap(), vec![want]);
        let refusing = FakeSetStatus {
            refuse: Some(Code::NotFound),
            ..FakeSetStatus::default()
        };
        let registry = fake_registry(refusing).await;
        let err = registry.set_status("u1", "c1", NEEDS_RECONNECT).await;
        assert_eq!(err.unwrap_err().code(), Code::NotFound);
    }
}
