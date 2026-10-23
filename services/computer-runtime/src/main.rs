//! Computer Runtime binary: health endpoint, the mTLS `Computer` gRPC server and the idle loop.

use std::net::SocketAddr;
use std::sync::Arc;

use computer_runtime::api::ComputerService;
use computer_runtime::clock::SystemClock;
use computer_runtime::config::{Config, TLS_ENV_PREFIX};
use computer_runtime::control::run_control_loop;
use computer_runtime::desktop::{DesktopDriver, FakeDesktopDriver, GrpcDesktopDriver};
use computer_runtime::driver::FakeDriver;
use computer_runtime::files::{FileActions, FileLimits};
use computer_runtime::idle::run_idle_loop;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::pg::PgStore;
use computer_runtime::shared::{ObjectStore, S3Objects, SharedFiles};
use service_kit::mtls::MtlsConfig;

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "computer-runtime";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4240;
/// Default gRPC port.
const DEFAULT_GRPC_PORT: u16 = 4241;
/// How often locks are scanned for expiry and idle warnings.
const CONTROL_SCAN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);
/// Default log level.
const DEFAULT_LOG_LEVEL: &str = "info";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let log_level = std::env::var("LOG_LEVEL").unwrap_or_else(|_| DEFAULT_LOG_LEVEL.to_string());
    service_kit::init_tracing(SERVICE_NAME, &log_level);
    let port = service_kit::env_or("PORT", DEFAULT_PORT);
    let grpc_port = service_kit::env_or("GRPC_PORT", DEFAULT_GRPC_PORT);
    let cfg = Config::from_env()?;
    let tls = MtlsConfig::from_env(TLS_ENV_PREFIX)?;

    // Only the in-memory fake exists yet (real drivers: #184). Refuse a configured real driver
    // rather than silently running the fake in its place.
    if !cfg.vm_driver.is_implemented() {
        return Err(format!(
            "VM_DRIVER={} is not implemented yet (#184); unset it or use fake",
            cfg.vm_driver.as_str()
        )
        .into());
    }
    tracing::warn!("using the in-memory fake VM driver; no real VMs are started");
    let desktops: Arc<dyn DesktopDriver> = if let Some(url) = &cfg.vm_daemon_url_template {
        Arc::new(GrpcDesktopDriver::new(
            tls.clone(),
            url.clone(),
            cfg.vm_daemon_tls_domain.clone(),
        ))
    } else {
        tracing::warn!("VM_DAEMON_URL_TEMPLATE not set: using the in-memory fake desktops");
        Arc::new(FakeDesktopDriver::new())
    };
    let pg = Arc::new(PgStore::connect(&cfg.database_url).await?);
    let objects: Option<Arc<dyn ObjectStore>> = if let Some(s3) = &cfg.shared_s3 {
        Some(Arc::new(
            S3Objects::new(s3).ok_or("invalid SHARED_FILES_S3_* endpoint")?,
        ))
    } else {
        tracing::warn!("SHARED_FILES_S3_* not set: the shared-file RPCs answer UNAVAILABLE");
        None
    };
    let lifecycle = Arc::new(
        Lifecycle::new(
            pg.clone(),
            Arc::new(FakeDriver::new()),
            Arc::new(SystemClock),
            cfg.image_version.clone(),
        )
        .with_desktops(desktops)
        .with_settings(pg.clone())
        .with_actions(pg.clone())
        .with_decision_ttl(cfg.decision_ttl_secs)
        .with_claim_timeout(cfg.claim_timeout)
        .with_locks(pg.clone()),
    );
    let files = Arc::new(FileActions::new(
        pg.clone(),
        pg.clone(),
        objects.clone(),
        lifecycle.control.clone(),
        Arc::new(SystemClock),
        cfg.decision_ttl_secs,
        FileLimits {
            agent_quota: cfg.files_agent_quota_bytes,
            user_quota: cfg.shared_quota_bytes,
        },
    ));
    let shared = Arc::new(SharedFiles::new(
        pg.clone(),
        pg,
        objects,
        Arc::new(SystemClock),
        cfg.shared_quota_bytes,
    ));
    tokio::spawn(run_idle_loop(
        lifecycle.clone(),
        cfg.idle,
        cfg.idle_scan_interval,
    ));
    tokio::spawn(run_control_loop(
        lifecycle.control.clone(),
        CONTROL_SCAN_INTERVAL,
    ));

    let health = tokio::spawn(service_kit::serve(
        SocketAddr::from(([0, 0, 0, 0], port)),
        service_kit::health_router(SERVICE_NAME),
        shutdown(),
    ));
    let grpc = tonic::transport::Server::builder()
        .tls_config(tls.server_tls())?
        .add_service(
            ComputerService::new(lifecycle)
                .with_shared(shared)
                .with_files(files)
                .into_server(),
        )
        .serve_with_shutdown(SocketAddr::from(([0, 0, 0, 0], grpc_port)), shutdown());
    grpc.await?;
    health.await??;
    Ok(())
}

async fn shutdown() {
    let _ = tokio::signal::ctrl_c().await;
}
