//! Egress Proxy binary: health endpoint plus the mTLS `KeyDistribution` gRPC server.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::Arc;

use egress_proxy::credentials::{CredentialStore, NoCredentials, VaultStore};
use egress_proxy::proxy::{self, ProxyConfig, ProxyState, ALLOWLIST_ENV, DEFAULT_PROXY_PORT};
use egress_proxy::vm::dev_gate::GuardDevGate;
use egress_proxy::vm::gate::{warn_if_no_system_hosts, EnforceGate};
use egress_proxy::vm::placement::PlacementGate;
use egress_proxy::vm::report::{self as gate_report, REPORT_EVERY};
use egress_proxy::vm::shadow::{GuardCheck, ShadowChecker, GUARD_URL_ENV};
use egress_proxy::vm::windows::SecretWindows;
use egress_proxy::vm::{GateMode, VmConfig};
use guard_proto::guard::v1::key_distribution_server::KeyDistributionServer;
use service_kit::mtls::MtlsConfig;
use token_verify::keys::{KeyPublisher, KeyState};
use tokio::net::TcpListener;

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "egress-proxy";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4210;
/// Default gRPC port.
const DEFAULT_GRPC_PORT: u16 = 4211;
/// Env prefix for `EGRESS_TLS_*` mTLS material.
const TLS_ENV_PREFIX: &str = "EGRESS";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // First: every TLS config below, and tonic, take the process default provider.
    service_kit::tls_provider::install_default()?;
    service_kit::init_tracing_from_env(SERVICE_NAME);
    let port = service_kit::env_or("PORT", DEFAULT_PORT);
    let grpc_port = service_kit::env_or("GRPC_PORT", DEFAULT_GRPC_PORT);
    let tls = MtlsConfig::from_env(TLS_ENV_PREFIX)?;
    let state = Arc::new(KeyState::new());

    let proxy_port = service_kit::env_or("PORT_PROXY", DEFAULT_PROXY_PORT);
    let allow_raw = std::env::var(ALLOWLIST_ENV).unwrap_or_default();
    let mut config = ProxyConfig::from_env()?;
    let vault = VaultStore::from_env();
    // The per-service token has a finite TTL (#819); the handle keeps it renewed until main returns.
    let _renewal = vault.as_ref().map(VaultStore::spawn_renewal);
    if vault.is_none() && config.disable_interception() {
        tracing::warn!(
            "VAULT_ADDR/VAULT_TOKEN unset: VM TLS interception is off, HTTPS is tunnelled"
        );
    }
    log_private_allowlist(&config);
    log_vm_private_allowlist(&config);
    let guard = wire_gate(&mut config.vm, &tls)?;
    log_dev_rules(&config.vm);
    if config.vm.dev_rules && config.vm.ca.is_none() {
        tracing::warn!("development rules on without interception: gated code hosts are refused");
    }
    if let Some(guard) = guard {
        tokio::spawn(gate_report::run(guard, config.vm.gate_mode, REPORT_EVERY));
    }
    let vm_port = config.vm.port;
    let proxy_state = Arc::new(ProxyState::with_config(
        state.clone(),
        credential_store(vault),
        ProxyState::parse_allowlist(&allow_raw),
        config,
    ));
    let listener = TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], proxy_port))).await?;
    if let Some(port) = vm_port {
        spawn_vm_listener(port, proxy_state.clone(), &tls).await?;
    }
    tokio::spawn(proxy::serve(listener, proxy_state));

    let health_addr = SocketAddr::from(([0, 0, 0, 0], port));
    let grpc_addr = SocketAddr::from(([0, 0, 0, 0], grpc_port));
    let health = tokio::spawn(service_kit::serve(
        health_addr,
        service_kit::health_router(SERVICE_NAME),
        service_kit::shutdown_signal(),
    ));
    let grpc = tonic::transport::Server::builder()
        .tls_config(tls.server_tls())?
        .add_service(KeyDistributionServer::new(KeyPublisher::new(
            state,
            "/policy-guard",
        )))
        .serve_with_shutdown(grpc_addr, service_kit::shutdown_signal());
    grpc.await?;
    health.await??;
    Ok(())
}

/// Guest-VM listener: only enabled when `EGRESS_VM_PROXY_PORT` is set. It must
/// never be published outside the host's VM network. Unusable mTLS material
/// stops the service here.
async fn spawn_vm_listener(
    port: u16,
    state: Arc<ProxyState>,
    tls: &MtlsConfig,
) -> Result<(), Box<dyn std::error::Error>> {
    let acceptor = proxy::vm_tls_acceptor(tls)?;
    let listener = TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], port))).await?;
    tracing::info!(port, "egress.vm_listener");
    tokio::spawn(proxy::serve_vm_mtls(listener, state, acceptor));
    Ok(())
}

/// The Guard client: a shadow checker or the enforcing gate, by mode, plus the
/// development gate, which is on wherever there is a client. `off` builds no
/// client and needs no Guard URL, so it never touches the Guard. The client is
/// returned for the mode report, which only the shadow and enforce modes send.
fn wire_gate(
    vm: &mut VmConfig,
    tls: &MtlsConfig,
) -> Result<Option<Arc<GuardCheck>>, Box<dyn std::error::Error>> {
    if !gate_report::reports_mode(vm.gate_mode) {
        return Ok(None);
    }
    let url = std::env::var(GUARD_URL_ENV).map_err(|_| format!("{GUARD_URL_ENV} must be set"))?;
    let backend = Arc::new(GuardCheck::connect(&url, tls)?);
    vm.attach_dev_gate(Arc::new(GuardDevGate::new(backend.clone())));
    let placement = Arc::new(PlacementGate::new(backend.clone()));
    vm.attach_placement(placement.clone());
    vm.attach_windows(Arc::new(SecretWindows::new(backend.clone(), placement)));
    tracing::info!(mode = ?vm.gate_mode, "egress.vm_gate");
    if vm.gate_mode == GateMode::Enforce {
        vm.gate = Some(Arc::new(EnforceGate::new(backend.clone())));
    } else {
        vm.shadow = Some(Arc::new(ShadowChecker::new(backend.clone())));
    }
    warn_if_no_system_hosts(vm);
    Ok(Some(backend))
}

/// One start-up line: whether the development rules are on and, when off, why.
fn log_dev_rules(vm: &VmConfig) {
    match vm.dev_rules_off_reason() {
        None => tracing::info!(on = true, "egress.dev_rules"),
        Some(reason) => tracing::info!(on = false, reason, "egress.dev_rules"),
    }
}

/// Sorted, comma-joined entries of an allowlist, for one log field.
fn sorted_entries(entries: &HashSet<String>) -> String {
    let mut sorted: Vec<&str> = entries.iter().map(String::as_str).collect();
    sorted.sort_unstable();
    sorted.join(",")
}

/// Private destinations weaken the public-only guarantee: always make them visible.
fn log_private_allowlist(config: &ProxyConfig) {
    if config.private_allowlist.is_empty() {
        return;
    }
    let entries = sorted_entries(&config.private_allowlist);
    tracing::warn!(entries = %entries, "egress.private_allowlist");
}

/// Same visibility for the guest-VM path's private destinations.
fn log_vm_private_allowlist(config: &ProxyConfig) {
    if config.vm_private_allowlist.is_empty() {
        return;
    }
    let entries = sorted_entries(&config.vm_private_allowlist);
    tracing::warn!(entries = %entries, "egress.vm_private_allowlist");
}

fn credential_store(vault: Option<VaultStore>) -> Arc<dyn CredentialStore> {
    if let Some(vault) = vault {
        return Arc::new(vault);
    }
    tracing::warn!("VAULT_ADDR/VAULT_TOKEN unset: credential lookups will fail closed");
    Arc::new(NoCredentials)
}
