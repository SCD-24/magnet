//! Each guest's mTLS identity, without which its VM daemon serves no gRPC API: a leaf
//! certificate with a new key, minted on every cold boot (never on a restore: the restored
//! daemon serves the certificate it loaded at boot) and signed by the issuer CA
//! ([`super::config::IssuerCa`]), and the read-only config drive carrying it. When it must be
//! renewed is [`super::renewal`]'s.
//!
//! The drive is [`VmLayout::config_drive`], attached as drive `config` (the third drive, guest
//! `/dev/vdc`) and mounted by the guest at `/etc/magnet`. Its root holds [`ENV_FILE`],
//! [`CERT_FILE`], [`KEY_FILE`] (mode 0600), [`BUNDLE_FILE`] and, when a VM CA is configured,
//! [`VM_CA_FILE`] and, when operator CAs are configured, [`EXTRA_CA_FILE`]. The files are staged in
//! [`VmLayout::config_staging`], inside the VM root, so the private key never leaves it; the
//! staging directory is removed once the image is built.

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

/// A VM's SPIFFE ID without its id: the runtime admits `/vm/<vm_id>` as that VM.
pub const VM_SPIFFE_PREFIX: &str = "spiffe://magnet.local/vm/";
/// How long a minted leaf certificate is valid: 30 days. The VM daemon loads its certificate
/// once, at boot, and a snapshot restore resumes that process from memory, so the leaf must
/// outlast every pause, hibernate and restore until the next cold boot. A VM whose leaf comes
/// within [`super::renewal::RENEWAL_MARGIN`] of this is cold-booted for a new one.
pub const VALIDITY: Duration = Duration::from_hours(30 * 24);
/// The VM daemon's environment file on the drive.
pub const ENV_FILE: &str = "vm-daemon.env";
/// The leaf certificate followed by the issuer CA certificate on the drive: the issuer may be an
/// intermediate of the bundle's root, so a peer verifying against the bundle needs it presented.
pub const CERT_FILE: &str = "tls.crt";
/// The leaf's private key on the drive (mode 0600).
pub const KEY_FILE: &str = "tls.key";
/// The trust bundle on the drive.
pub const BUNDLE_FILE: &str = "bundle.pem";
/// The VM CA certificate on the drive (mode 0644), staged only when
/// [`super::config::IssuerCa::vm_ca_cert`] is set. The guest's VM daemon installs it into its trust
/// store.
pub const VM_CA_FILE: &str = "magnet-ca.crt";
/// The operator CA certificates on the drive (mode 0644), staged only when
/// [`super::config::IssuerCa::extra_ca_certs`] is set; the guest sees it at
/// `/etc/magnet/extra-ca.crt`: PEM, one or more CA certificates.
pub const EXTRA_CA_FILE: &str = "extra-ca.crt";
/// Mode of [`VM_CA_FILE`] and [`EXTRA_CA_FILE`]: they are public certificates.
const VM_CA_MODE: u32 = 0o644;
/// Where the guest mounts the drive.
const GUEST_DIR: &str = "/etc/magnet";
/// Where the guest sees the shared disk, the fourth drive after the root, workspace and config
/// drives.
const SHARED_DISK_DEVICE: &str = "/dev/vdd";
/// Size of the drive image: an ext4 without a journal, holding four small files.
const DRIVE_BYTES: u64 = 1 << 20;

/// A minted leaf certificate and its private key, in PEM. No `Debug`: the key is never logged.
pub struct Identity {
    /// The leaf certificate.
    pub cert_pem: String,
    /// The leaf's private key.
    pub key_pem: String,
}

/// Mints a leaf for `vm_id` with a new key, signed by the CA (`ca_cert_pem`, `ca_key_pem`):
/// SAN URI `spiffe://magnet.local/vm/<vm_id>`, SAN DNS [`DEFAULT_VM_DAEMON_TLS_DOMAIN`] (the
/// name the runtime dials the daemon by), server and client auth, valid from `now` (whole
/// seconds) for [`VALIDITY`].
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

/// Refuses an issuer certificate rcgen 0.13 could not convert ([`service_kit::ca_cert::is_ca`]);
/// whether it is a CA is left to the issuer, as before.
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
    // rcgen's own epoch, so this crate needs no direct `time` dependency.
    params.not_before = rcgen::date_time_ymd(1970, 1, 1) + since_epoch(now)?;
    params.not_after = params.not_before + VALIDITY;
    Ok(params)
}

/// `now` since the Unix epoch, in whole seconds (a leaf's precision).
fn since_epoch(now: SystemTime) -> Result<Duration, DriverError> {
    let since = now
        .duration_since(UNIX_EPOCH)
        .map_err(|e| failed("clock", &e))?;
    Ok(Duration::from_secs(since.as_secs()))
}

/// The notAfter of a leaf minted at `now`: [`VALIDITY`] after `now` in whole seconds.
pub fn not_after(now: SystemTime) -> Result<SystemTime, DriverError> {
    Ok(UNIX_EPOCH + since_epoch(now)? + VALIDITY)
}

fn failed(what: &str, e: &dyn std::fmt::Display) -> DriverError {
    DriverError::new(format!("{what}: {e}"))
}

/// Mints a fresh identity for the VM and rebuilds its config drive, for a cold boot: the files
/// are staged, packed into an ext4 image ([`HostTools::make_ext4_from_dir`]) as `config.ext4.tmp` (mode 0600, handed to the
/// jailer uid like the other drives), which is renamed over the drive; the leaf's notAfter is
/// then recorded ([`renewal::record`], which syncs the VM root). The staging directory is
/// removed whether or not that worked; `guard` removes both temps if the call is dropped or
/// fails. `vm` supplies the ids in the env file ([`daemon_env`]).
pub async fn write_config_drive(
    tools: &dyn HostTools,
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
    vm: &VmSpec,
    guard: &mut OpGuard,
) -> Result<(), DriverError> {
    let (staging, drive) = (layout.config_staging(), layout.config_drive());
    let tmp = drive.with_extension("ext4.tmp");
    guard.track_temp(staging.clone());
    guard.track_temp(tmp.clone());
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

/// Writes the drive's files, with a leaf minted at `now`, into a fresh `dir` (mode 0700).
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

/// The PEM certificates of `file` and nothing else ([`certificates_pem`]), for a file whose
/// contents go to a guest's drive as they are on the host: the issuer certificate and the trust
/// bundle. A key, or anything else that is not a certificate, in either is refused (`what`
/// names the file), so it can never reach a drive.
async fn certificates(file: &Path, what: &str) -> Result<String, DriverError> {
    certificates_pem(&read(file).await?).ok_or_else(|| failed(what, &"not only PEM certificates"))
}

/// Writes [`VM_CA_FILE`] when a VM CA is configured. Only the one certificate
/// ([`ca_certificate_pem`]) of the configured file is written, never anything else it holds.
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

/// Writes [`EXTRA_CA_FILE`] when operator CAs are configured. Only the CA certificates
/// ([`ca_certificates_pem`]) of the configured file are written, never anything else it holds.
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

/// The leaf PEM followed by the issuer CA PEM (the [`CERT_FILE`] chain).
fn chain_pem(leaf: &str, issuer: &str) -> String {
    let sep = if leaf.ends_with('\n') { "" } else { "\n" };
    format!("{leaf}{sep}{issuer}")
}

/// The VM daemon's environment: `VM_DAEMON_TLS_*` naming the files where the guest mounts them,
/// and `VM_DAEMON_USER_ID` and `VM_DAEMON_VM_ID`, which switch on its `/shared` sync, and
/// `VM_DAEMON_SHARED_DISK`, the device holding `/shared` and the sync state. An
/// own-computer (isolated) VM also gets `VM_DAEMON_SYNC_AGENT_ID`, the agent the sync pulls and
/// writes for; a shared VM has none.
///
/// # Errors
/// When an id is empty or has a character outside ASCII letters and digits, so no id can add a
/// line to the file.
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

/// `id` if it is safe as an env file value.
fn env_id<'a>(what: &str, id: &'a str) -> Result<&'a str, DriverError> {
    if !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Ok(id);
    }
    Err(failed(what, &"not alphanumeric"))
}

/// Packs `dir` into a new ext4 image at `image` (mode 0600, root owned by uid 0).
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

/// Refuses to restore a snapshot taken before the config drive existed, or whose drive is
/// gone (a restore loads the drive as it is): its guest has no `/dev/vdc`, so no identity, and
/// only a reset (a cold boot of the image, keeping `/home`) brings the VM back with one.
/// Firecracker writes each drive's host path into `vmstate` verbatim, so a snapshot with the
/// drive names [`VmLayout::config_drive`] there.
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
