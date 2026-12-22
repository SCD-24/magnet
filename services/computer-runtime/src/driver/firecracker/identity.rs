use std::fs::Permissions;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rcgen::string::Ia5String;
use rcgen::{
    CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, Issuer, KeyPair,
    KeyUsagePurpose, SanType,
};

use super::config::{ca_certificate_pem, ca_certificates_pem, certificates_pem, FirecrackerConfig};
use super::files::{self, io_err};
use super::layout::VmLayout;
use super::renewal;
use crate::config::DEFAULT_VM_DAEMON_TLS_DOMAIN;
use crate::driver::host_tools::HostTools;
use crate::driver::launcher::OpGuard;
use crate::driver::{DriverError, VmSpec};
use crate::machine::VmKind;

pub const VM_SPIFFE_PREFIX: &str = "spiffe://magnet.local/vm/";
pub const VALIDITY: Duration = Duration::from_hours(30 * 24);
pub const ENV_FILE: &str = "vm-daemon.env";
pub const CERT_FILE: &str = "tls.crt";
pub const KEY_FILE: &str = "tls.key";
pub const BUNDLE_FILE: &str = "bundle.pem";
pub const VM_CA_FILE: &str = "magnet-ca.crt";
pub const EXTRA_CA_FILE: &str = "extra-ca.crt";
const VM_CA_MODE: u32 = 0o644;
const GUEST_DIR: &str = "/etc/magnet";
const SHARED_DISK_DEVICE: &str = "/dev/vdd";
const DRIVE_BYTES: u64 = 1 << 20;

pub struct Identity {
    pub cert_pem: String,
    pub key_pem: String,
}

pub fn mint(
    ca_cert_pem: &str,
    ca_key_pem: &str,
    vm_id: &str,
    now: SystemTime,
) -> Result<Identity, DriverError> {
    let ca_key = KeyPair::from_pem(ca_key_pem).map_err(|e| failed("issuer CA key", &e))?;
    check_issuer(ca_cert_pem).map_err(|e| failed("issuer CA certificate", &e))?;
    let ca = Issuer::from_ca_cert_pem(ca_cert_pem, ca_key)
        .map_err(|e| failed("issuer CA certificate", &e))?;
    let key = KeyPair::generate().map_err(|e| failed("leaf key", &e))?;
    let cert = leaf_params(vm_id, now)?
        .signed_by(&key, &ca)
        .map_err(|e| failed("leaf certificate", &e))?;
    Ok(Identity {
        cert_pem: cert.pem(),
        key_pem: key.serialize_pem(),
    })
}

fn check_issuer(ca_cert_pem: &str) -> Result<(), Box<dyn std::error::Error>> {
    let (_, pem) = x509_parser::pem::parse_x509_pem(ca_cert_pem.as_bytes())?;
    service_kit::ca_cert::is_ca(&pem.contents)?;
    Ok(())
}

fn leaf_params(vm_id: &str, now: SystemTime) -> Result<CertificateParams, DriverError> {
    let mut params = CertificateParams::new(vec![DEFAULT_VM_DAEMON_TLS_DOMAIN.to_string()])
        .map_err(|e| failed("leaf names", &e))?;
    let uri = Ia5String::try_from(format!("{VM_SPIFFE_PREFIX}{vm_id}"))
        .map_err(|e| failed("leaf SPIFFE ID", &e))?;
    params.subject_alt_names.push(SanType::URI(uri));
    params.distinguished_name = DistinguishedName::new();
    params.distinguished_name.push(DnType::CommonName, vm_id);
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![
        ExtendedKeyUsagePurpose::ServerAuth,
        ExtendedKeyUsagePurpose::ClientAuth,
    ];
    params.use_authority_key_identifier_extension = true;
    params.not_before = rcgen::date_time_ymd(1970, 1, 1) + since_epoch(now)?;
    params.not_after = params.not_before + VALIDITY;
    Ok(params)
}

fn since_epoch(now: SystemTime) -> Result<Duration, DriverError> {
    let since = now
        .duration_since(UNIX_EPOCH)
        .map_err(|e| failed("clock", &e))?;
    Ok(Duration::from_secs(since.as_secs()))
}

pub fn not_after(now: SystemTime) -> Result<SystemTime, DriverError> {
    Ok(UNIX_EPOCH + since_epoch(now)? + VALIDITY)
}

fn failed(what: &str, e: &dyn std::fmt::Display) -> DriverError {
    DriverError::new(format!("{what}: {e}"))
}

pub async fn write_config_drive(
    tools: &dyn HostTools,
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
    vm: &VmSpec,
    guard: &mut OpGuard,
) -> Result<(), DriverError> {
    guard.track_temp(layout.config_staging());
    guard.track_temp(layout.config_drive().with_extension("ext4.tmp"));
    write_config_drive_tracked(tools, cfg, layout, vm).await
}

pub(super) async fn write_config_drive_tracked(
    tools: &dyn HostTools,
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
    vm: &VmSpec,
) -> Result<(), DriverError> {
    let (staging, drive) = (layout.config_staging(), layout.config_drive());
    let tmp = drive.with_extension("ext4.tmp");
    files::remove(&tmp).await?;
    let now = SystemTime::now();
    let built = match stage(cfg, vm, &staging, now).await {
        Ok(()) => pack(tools, &staging, &tmp).await,
        Err(e) => Err(e),
    };
    let removed = files::remove(&staging).await;
    built.and(removed)?;
    files::own(cfg, &tmp)?;
    files::rename(&tmp, &drive)?;
    renewal::record(layout, not_after(now)?).await
}

async fn stage(
    cfg: &FirecrackerConfig,
    vm: &VmSpec,
    dir: &Path,
    now: SystemTime,
) -> Result<(), DriverError> {
    let env = daemon_env(vm)?;
    files::remove(dir).await?;
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(dir)
        .map_err(|e| io_err(dir, &e))?;
    let ca_cert = certificates(&cfg.issuer.cert, "issuer CA certificate").await?;
    let ca_key = read(&cfg.issuer.key).await?;
    let id = mint(&ca_cert, &ca_key, &vm.id, now)?;
    let bundle = certificates(&cfg.issuer.bundle, "trust bundle").await?;
    files::write_synced(&dir.join(ENV_FILE), env.as_bytes()).await?;
    let chain = chain_pem(&id.cert_pem, &ca_cert);
    files::write_synced(&dir.join(CERT_FILE), chain.as_bytes()).await?;
    files::write_private(&dir.join(KEY_FILE), id.key_pem.as_bytes()).await?;
    files::write_synced(&dir.join(BUNDLE_FILE), bundle.as_bytes()).await?;
    stage_vm_ca(cfg, dir).await?;
    stage_extra_ca(cfg, dir).await
}

async fn certificates(file: &Path, what: &str) -> Result<String, DriverError> {
    certificates_pem(&read(file).await?).ok_or_else(|| failed(what, &"not only PEM certificates"))
}

async fn stage_vm_ca(cfg: &FirecrackerConfig, dir: &Path) -> Result<(), DriverError> {
    let Some(file) = &cfg.issuer.vm_ca_cert else {
        return Ok(());
    };
    let cert = ca_certificate_pem(&read(file).await?)
        .ok_or_else(|| failed("VM CA certificate", &"not a single PEM certificate"))?;
    let staged = dir.join(VM_CA_FILE);
    files::write_synced(&staged, cert.as_bytes()).await?;
    tokio::fs::set_permissions(&staged, Permissions::from_mode(VM_CA_MODE))
        .await
        .map_err(|e| io_err(&staged, &e))
}

async fn stage_extra_ca(cfg: &FirecrackerConfig, dir: &Path) -> Result<(), DriverError> {
    let Some(file) = &cfg.issuer.extra_ca_certs else {
        return Ok(());
    };
    let certs = ca_certificates_pem(&read(file).await?)
        .ok_or_else(|| failed("extra CA certificates", &"not only PEM CA certificates"))?;
    let staged = dir.join(EXTRA_CA_FILE);
    files::write_synced(&staged, certs.as_bytes()).await?;
    tokio::fs::set_permissions(&staged, Permissions::from_mode(VM_CA_MODE))
        .await
        .map_err(|e| io_err(&staged, &e))
}

fn chain_pem(leaf: &str, issuer: &str) -> String {
    let sep = if leaf.ends_with('\n') { "" } else { "\n" };
    format!("{leaf}{sep}{issuer}")
}

fn daemon_env(vm: &VmSpec) -> Result<String, DriverError> {
    let mut env = format!(
        "VM_DAEMON_TLS_CERT={GUEST_DIR}/{CERT_FILE}\n\
         VM_DAEMON_TLS_KEY={GUEST_DIR}/{KEY_FILE}\n\
         VM_DAEMON_TLS_BUNDLE={GUEST_DIR}/{BUNDLE_FILE}\n\
         VM_DAEMON_USER_ID={}\n\
         VM_DAEMON_VM_ID={}\n\
         VM_DAEMON_SHARED_DISK={SHARED_DISK_DEVICE}\n",
        env_id("user id", &vm.user_id)?,
        env_id("vm id", &vm.id)?
    );
    if let (VmKind::Isolated, Some(agent)) = (vm.kind, &vm.agent_id) {
        let agent = env_id("agent id", agent)?;
        env.extend(["VM_DAEMON_SYNC_AGENT_ID=", agent, "\n"]);
    }
    Ok(env)
}

fn env_id<'a>(what: &str, id: &'a str) -> Result<&'a str, DriverError> {
    if !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Ok(id);
    }
    Err(failed(what, &"not alphanumeric"))
}

async fn pack(tools: &dyn HostTools, dir: &Path, image: &Path) -> Result<(), DriverError> {
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(image)
        .map_err(|e| io_err(image, &e))?;
    file.set_len(DRIVE_BYTES).map_err(|e| io_err(image, &e))?;
    drop(file);
    tools.make_ext4_from_dir(image, dir).await?;
    files::sync(vec![image.to_path_buf()]).await
}

async fn read(path: &Path) -> Result<String, DriverError> {
    tokio::fs::read_to_string(path)
        .await
        .map_err(|e| io_err(path, &e))
}

pub async fn check_snapshot(layout: &VmLayout) -> Result<(), DriverError> {
    if !layout.config_drive().is_file() {
        return Err(DriverError::snapshot_unusable(
            crate::driver::ColdBootReason::SnapshotRefused,
            format!(
                "restore: vm {} has no config drive (/dev/vdc); reset the vm",
                layout.vm_id()
            ),
        ));
    }
    let path = layout.snapshot_vmstate();
    let drive = layout.api_path(&layout.config_drive())?;
    let needle = drive.as_os_str().as_bytes();
    let state = tokio::fs::read(&path)
        .await
        .map_err(|e| io_err(&path, &e))?;
    if state.windows(needle.len()).any(|w| w == needle) {
        return Ok(());
    }
    Err(DriverError::snapshot_unusable(
        crate::driver::ColdBootReason::SnapshotRefused,
        format!(
            "restore: the snapshot of vm {} predates the config drive (/dev/vdc); reset the vm",
            layout.vm_id()
        ),
    ))
}

#[cfg(test)]
#[path = "identity_tests.rs"]
pub(crate) mod tests;
