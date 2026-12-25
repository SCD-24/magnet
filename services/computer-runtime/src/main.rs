use std::net::SocketAddr;
use std::sync::Arc;

use computer_runtime::api::ComputerService;
use computer_runtime::clock::SystemClock;
use computer_runtime::config::{Config, DriverConfig, TLS_ENV_PREFIX};
use computer_runtime::control::run_control_loop;
use computer_runtime::desktop::{DesktopDriver, FakeDesktopDriver, GrpcDesktopDriver, VsockDialer};
use computer_runtime::driver::firecracker::host;
use computer_runtime::driver::{build, DriverError, VmDriver};
use computer_runtime::files::{FileActions, FileLimits};
use computer_runtime::idle::{run_idle_loop, run_sweep_loop};
use computer_runtime::lifecycle::{log_image_versions, Lifecycle};
use computer_runtime::peer_issuer::{self, PeerIssuer};
use computer_runtime::pg::PgStore;
use computer_runtime::release::{run_orphan_loop, ORPHAN_SCAN_INTERVAL};
use computer_runtime::shared::{
    run_release_sweep_loop, ObjectStore, ReleaseSweepMode, S3Objects, SharedFiles,
    RELEASE_SWEEP_INTERVAL,
};
use computer_runtime::shutdown::{shutdown_on, stop_servers, termination_signal};
use computer_runtime::store::VmRow;
use guard_proto::guard::v1::key_distribution_server::KeyDistributionServer;
use service_kit::mtls::MtlsConfig;
use token_verify::keys::{KeyPublisher, KeyState};

const SERVICE_NAME: &str = "computer-runtime";
const DEFAULT_PORT: u16 = 4240;
const DEFAULT_GRPC_PORT: u16 = 4241;
const CONTROL_SCAN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);
const GUARD_WORKLOAD: &str = "/policy-guard";
const SYNC_RELAY_HOST: &str = "127.0.0.1";

fn init_process() -> Result<(), Box<dyn std::error::Error>> {
    service_kit::tls_provider::install_default()?;
    service_kit::init_tracing_from_env(SERVICE_NAME);
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    init_process()?;
    let port = service_kit::env_or("PORT", DEFAULT_PORT);
    let grpc_port = service_kit::env_or("GRPC_PORT", DEFAULT_GRPC_PORT);
    let cfg = Config::from_env()?;
    let tls = MtlsConfig::from_env(TLS_ENV_PREFIX)?;

    let driver_cfg = driver_config(&cfg.vm_driver, grpc_port);
    let peers = PeerIssuer::from_driver(&driver_cfg, &tls)?;
    check_target_image(&driver_cfg, &cfg.image_version)?;
    let driver = start_driver(&driver_cfg).await?;
    let keys = Arc::new(KeyState::new());
    let desktops = desktops_for(&cfg, &driver_cfg, &tls, keys.clone());
    let pg = Arc::new(PgStore::connect(&cfg.database_url).await?);
    log_image_versions(pg.as_ref(), &cfg.image_version, &|v| {
        image_installed(&driver_cfg, v)
    })
    .await;
    let objects = shared_objects(&cfg)?;
    let lifecycle = Arc::new(
        Lifecycle::new(
            pg.clone(),
            driver,
            Arc::new(SystemClock),
            cfg.image_version.clone(),
        )
        .with_desktops(desktops)
        .with_settings(pg.clone())
        .with_actions(pg.clone())
        .with_claim_timeout(cfg.claim_timeout)
        .with_pause_after(cfg.idle.pause_after)
        .with_locks(pg.clone())
        .with_packages(pg.clone())
        .with_programs(pg.clone())
        .with_vm_programs(pg.clone())
        .with_keep_awake(pg.clone())
        .with_wakes(pg.clone())
        .with_scratch_clears(pg.clone())
        .with_keep_awake_limits(cfg.keep_awake)
        .with_wake_limits(cfg.wake),
    );
    let lost = lifecycle.reconcile_lost_vmms().await;
    tracing::info!(failed = lost.len(), "reconciled vms against the driver");
    spawn_startup_recovery(&lifecycle, lost);
    let files = Arc::new(FileActions::new(
        pg.clone(),
        pg.clone(),
        objects.clone(),
        lifecycle.control.clone(),
        Arc::new(SystemClock),
        pg.clone(),
        FileLimits {
            agent_quota: cfg.files_agent_quota_bytes,
            user_quota: cfg.shared_quota_bytes,
        },
    ));
    let shared = Arc::new(
        SharedFiles::new(
            pg.clone(),
            pg.clone(),
            objects.clone(),
            Arc::new(SystemClock),
            cfg.shared_quota_bytes,
        )
        .with_write_scope(cfg.shared_sync_write_scope),
    );
    let (release, stop) = stop_servers();
    tokio::spawn(shutdown_on(
        termination_signal()?,
        spawn_loops(&lifecycle, &cfg, pg, objects),
        lifecycle.clone(),
        cfg.shutdown_hibernate_deadline,
        release,
    ));

    let health = tokio::spawn(service_kit::serve(
        SocketAddr::from(([0, 0, 0, 0], port)),
        computer_runtime::metrics::with_route(service_kit::health_router(SERVICE_NAME)),
        stop.clone().wait(),
    ));
    let grpc = peer_issuer::server(&tls, peers)?
        .add_service(
            ComputerService::new(lifecycle)
                .with_shared(shared)
                .with_files(files)
                .with_keys(keys.clone())
                .with_idle(cfg.idle)
                .into_server(),
        )
        .add_service(KeyDistributionServer::new(KeyPublisher::new(
            keys,
            GUARD_WORKLOAD,
        )))
        .serve_with_shutdown(SocketAddr::from(([0, 0, 0, 0], grpc_port)), stop.wait());
    grpc.await?;
    health.await??;
    Ok(())
}

fn shared_objects(cfg: &Config) -> Result<Option<Arc<dyn ObjectStore>>, &'static str> {
    let Some(s3) = &cfg.shared_s3 else {
        tracing::warn!("SHARED_FILES_S3_* not set: the shared-file RPCs answer UNAVAILABLE");
        return Ok(None);
    };
    let objects = S3Objects::new(s3).ok_or("invalid SHARED_FILES_S3_* endpoint")?;
    Ok(Some(Arc::new(objects)))
}

fn spawn_startup_recovery(lifecycle: &Arc<Lifecycle>, lost: Vec<VmRow>) {
    let recovering = lifecycle.clone();
    tokio::spawn(async move { recovering.recover_lost_programs(lost).await });
    let waking = lifecycle.clone();
    tokio::spawn(async move {
        let woken = waking.wake_recorded_program_vms().await;
        tracing::info!(woken, "woke hibernated vms with recorded programs");
    });
}

fn spawn_loops(
    lifecycle: &Arc<Lifecycle>,
    cfg: &Config,
    sweep_store: Arc<PgStore>,
    sweep_objects: Option<Arc<dyn ObjectStore>>,
) -> Vec<tokio::task::JoinHandle<()>> {
    let idle_loop = tokio::spawn(run_idle_loop(
        lifecycle.clone(),
        cfg.idle,
        cfg.idle_scan_interval,
    ));
    let sweep_loop = tokio::spawn(run_sweep_loop(lifecycle.clone(), cfg.idle_scan_interval));
    let control_loop = tokio::spawn(run_control_loop(
        lifecycle.control.clone(),
        CONTROL_SCAN_INTERVAL,
    ));
    let orphan_loop = tokio::spawn(run_orphan_loop(
        lifecycle.clone(),
        ORPHAN_SCAN_INTERVAL,
        cfg.shared_tmp_ttl_secs,
    ));
    let mut loops = vec![idle_loop, sweep_loop, control_loop, orphan_loop];
    if cfg.shared_release_sweep != ReleaseSweepMode::Off {
        tracing::info!(mode = ?cfg.shared_release_sweep, "shared release sweep loop started");
        loops.push(tokio::spawn(run_release_sweep_loop(
            cfg.shared_release_sweep,
            sweep_store,
            sweep_objects,
            Arc::new(SystemClock),
            RELEASE_SWEEP_INTERVAL,
        )));
    }
    loops
}

fn driver_config(cfg: &DriverConfig, grpc_port: u16) -> DriverConfig {
    match cfg {
        DriverConfig::Fake => DriverConfig::Fake,
        DriverConfig::Firecracker(fc) => {
            let mut fc = fc.clone();
            fc.relays.sync = Some(format!("{SYNC_RELAY_HOST}:{grpc_port}"));
            DriverConfig::Firecracker(fc)
        }
    }
}

fn desktops_for(
    cfg: &Config,
    driver: &DriverConfig,
    tls: &MtlsConfig,
    keys: Arc<KeyState>,
) -> Arc<dyn DesktopDriver> {
    let tls_domain = cfg.vm_daemon_tls_domain.clone();
    match (driver, &cfg.vm_daemon_url_template) {
        (DriverConfig::Firecracker(fc), url) => {
            if url.is_some() {
                tracing::warn!(
                    "VM_DAEMON_URL_TEMPLATE is ignored with the Firecracker driver: the VM daemon is dialed over vsock"
                );
            }
            let dialer = VsockDialer::new(tls.clone(), tls_domain, fc.clone());
            Arc::new(
                GrpcDesktopDriver::with_dialer(Arc::new(dialer), keys)
                    .with_ready_timeout(cfg.vm_ready_timeout),
            )
        }
        (DriverConfig::Fake, Some(url)) => Arc::new(
            GrpcDesktopDriver::new(tls.clone(), url.clone(), tls_domain, keys)
                .with_ready_timeout(cfg.vm_ready_timeout),
        ),
        (DriverConfig::Fake, None) => {
            tracing::warn!("VM_DAEMON_URL_TEMPLATE not set: using the in-memory fake desktops");
            Arc::new(FakeDesktopDriver::new())
        }
    }
}

fn check_target_image(cfg: &DriverConfig, version: &str) -> Result<(), DriverError> {
    let DriverConfig::Firecracker(fc) = cfg else {
        return Ok(());
    };
    match host::target_image(fc, version) {
        Ok(digest) => {
            tracing::info!(image_version = version, digest, "target image");
            Ok(())
        }
        Err(e) => {
            tracing::error!(error = %e, "cannot start without the target image");
            Err(e)
        }
    }
}

fn image_installed(cfg: &DriverConfig, version: &str) -> bool {
    match cfg {
        DriverConfig::Firecracker(fc) => host::image_installed(fc, version),
        DriverConfig::Fake => true,
    }
}

async fn start_driver(cfg: &DriverConfig) -> Result<Arc<dyn VmDriver>, DriverError> {
    let driver = match build(cfg).await {
        Ok(driver) => driver,
        Err(e) => {
            tracing::error!(error = %e, "cannot start the VM driver");
            return Err(e);
        }
    };
    match cfg {
        DriverConfig::Fake => {
            tracing::warn!("using the in-memory fake VM driver; no real VMs are started");
        }
        DriverConfig::Firecracker(fc) => tracing::info!(
            state_dir = %fc.state_dir.display(),
            archive_dir = %fc.archive_dir.display(),
            "using the Firecracker VM driver"
        ),
    }
    Ok(driver)
}
