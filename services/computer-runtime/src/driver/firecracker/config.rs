//! `FIRECRACKER_*` configuration of the Firecracker driver.

use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Component, PathBuf};

use super::size::{self, SizeCaps};
use super::vsock;
use crate::config::ConfigError;
use crate::driver::relay_tls::EgressTarget;

/// Guest vCPUs when `FIRECRACKER_VCPUS` is unset.
pub const DEFAULT_VCPUS: u8 = 2;
/// Guest memory in MiB when `FIRECRACKER_MEM_MIB` is unset.
pub const DEFAULT_MEM_MIB: u32 = 2048;
/// Workspace volume size in GiB when `FIRECRACKER_WORKSPACE_GIB` is unset.
pub const DEFAULT_WORKSPACE_GIB: u32 = 100;
/// Kernel command line when `FIRECRACKER_BOOT_ARGS` is unset. No `root=`: Firecracker appends
/// `root=/dev/vda rw` itself for the drive marked `is_root_device` (writable).
pub const DEFAULT_BOOT_ARGS: &str = "console=ttyS0 reboot=k panic=1 pci=off init=/sbin/init";
/// Most guest vCPUs Firecracker accepts.
pub(super) const MAX_VCPUS: u8 = 32;
/// Least guest memory in MiB.
const MIN_MEM_MIB: u32 = 128;
/// Longest DNS name accepted as a relay target host.
const MAX_DNS_NAME_LEN: usize = 253;
/// Longest label of a DNS name.
const MAX_DNS_LABEL_LEN: usize = 63;
/// Most CA certificates `COMPUTER_VM_EXTRA_CA_CERTS` may hold. Must match vm-daemon's
/// `MAX_EXTRA_CAS` (`services/vm-daemon/src/trust.rs`): the crates share no code, and the guest
/// installs none of a file with more.
const MAX_EXTRA_CA_CERTS: usize = 32;

/// The jailer that confines each Firecracker process (chroot, uid/gid, network namespace).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Jailer {
    /// `jailer` binary.
    pub bin: PathBuf,
    /// Uid Firecracker drops to.
    pub uid: u32,
    /// Gid Firecracker drops to.
    pub gid: u32,
}

/// The fixed `host:port` each guest-to-host vsock port is relayed to. A port without a target
/// has no relay: the guest's connection to it fails.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RelayTargets {
    /// The runtime's own gRPC listener, for [`vsock::SYNC_PORT`]. Set by the binary; never
    /// read from the environment.
    pub sync: Option<String>,
    /// The Egress Proxy's VM listener (`FIRECRACKER_EGRESS_PROXY_ADDR`), for
    /// [`vsock::EGRESS_PROXY_PORT`], with the mTLS client config that dials it.
    pub egress_proxy: Option<EgressTarget>,
    /// The object store, for [`vsock::OBJECT_STORE_PORT`]: `FIRECRACKER_OBJECT_STORE_ADDR`,
    /// else the host and port of `SHARED_FILES_S3_PUBLIC_ENDPOINT` (the host the guest's
    /// presigned URLs name), else of `SHARED_FILES_S3_ENDPOINT`.
    pub object_store: Option<String>,
}

impl RelayTargets {
    /// Each guest-to-host vsock port that has a target, with it.
    #[must_use]
    pub fn by_port(&self) -> Vec<(u32, &str)> {
        [
            (vsock::SYNC_PORT, self.sync.as_deref()),
            (
                vsock::EGRESS_PROXY_PORT,
                self.egress_proxy.as_ref().map(EgressTarget::addr),
            ),
            (vsock::OBJECT_STORE_PORT, self.object_store.as_deref()),
        ]
        .into_iter()
        .filter_map(|(port, target)| target.map(|t| (port, t)))
        .collect()
    }
}

/// The issuer CA that signs the per-VM leaf certificates, and the trust bundle handed to each
/// guest with its leaf. Only the paths are held; the files' contents are never read here and
/// never logged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IssuerCa {
    /// CA certificate (`VM_ISSUER_CA_CERT`).
    pub cert: PathBuf,
    /// CA private key (`VM_ISSUER_CA_KEY`).
    pub key: PathBuf,
    /// The runtime's own trust bundle (`COMPUTER_TLS_BUNDLE`), copied to each guest's config
    /// drive as the VM daemon's bundle.
    pub bundle: PathBuf,
    /// The certificate (`COMPUTER_VM_CA_CERT`, a PEM file) of the CA the guests are to trust,
    /// staged on each config drive; unset stages nothing. Only a certificate is accepted
    /// ([`ca_certificate_pem`]), so no key can reach a drive through it.
    pub vm_ca_cert: Option<PathBuf>,
    /// A PEM file (`COMPUTER_VM_EXTRA_CA_CERTS`) of one or more operator CA certificates the
    /// guests are to trust, staged on each config drive independently of `vm_ca_cert`; unset
    /// stages nothing. Only CA certificates are accepted ([`ca_certificates_pem`]), so no key
    /// can reach a drive through it.
    pub extra_ca_certs: Option<PathBuf>,
}

/// How the Firecracker driver runs VMs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirecrackerConfig {
    /// `firecracker` binary.
    pub firecracker_bin: PathBuf,
    /// The jailer, when Firecracker runs jailed.
    pub jailer: Option<Jailer>,
    /// Per-VM files live under `<state_dir>/<firecracker binary name>/<vm_id>/root`.
    pub state_dir: PathBuf,
    /// Images live under `<image_dir>/<image_version>/`.
    pub image_dir: PathBuf,
    /// Cold storage: archived VMs live under `<archive_dir>/<vm_id>/`.
    pub archive_dir: PathBuf,
    /// Guest vCPUs.
    pub vcpus: u8,
    /// Guest memory in MiB.
    pub mem_mib: u32,
    /// Workspace volume size in GiB.
    pub workspace_gib: u32,
    /// Shared disk size in GiB (`FIRECRACKER_SHARED_GIB`, [`super::shared_disk`]).
    pub shared_gib: u32,
    /// The most an agent's VM may be given.
    pub caps: SizeCaps,
    /// Run each jailed VMM in its own empty network namespace (requires the jailer). The guest
    /// never has a network interface either way.
    pub network: bool,
    /// Kernel command line.
    pub boot_args: String,
    /// Targets of the guest-to-host vsock relays. Boxed to keep this config, and the
    /// `DriverConfig` variant carrying it, small.
    pub relays: Box<RelayTargets>,
    /// The issuer CA for the per-VM leaf certificates. Boxed for the same reason as `relays`.
    pub issuer: Box<IssuerCa>,
    /// Seconds a workspace grow may take: [`super::grow::GROW_TIMEOUT_SECS`] unless the
    /// service's lease is shorter ([`super::grow::grow_budget`], set by `crate::config::Config`).
    /// Whole seconds keep this config, and the `DriverConfig` variant carrying it, small.
    pub grow_timeout_secs: u32,
}

impl FirecrackerConfig {
    /// Reads the configuration from the process environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    /// Reads the configuration through `get` (an environment lookup). Empty values count as
    /// unset.
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let get = |k: &str| get(k).filter(|v| !v.is_empty());
        let state_dir = path(&get, "FIRECRACKER_STATE_DIR")?;
        let archive_dir = path(&get, "FIRECRACKER_ARCHIVE_DIR")?;
        if archive_dir.starts_with(&state_dir) {
            return Err(err("FIRECRACKER_ARCHIVE_DIR"));
        }
        let jailer = jailer(&get)?;
        let network = match get("FIRECRACKER_NETWORK").as_deref() {
            None | Some("true") => true,
            Some("false") => false,
            Some(_) => return Err(err("FIRECRACKER_NETWORK")),
        };
        if network && jailer.is_none() {
            return Err(err("FIRECRACKER_JAILER_BIN"));
        }
        let vcpus = num(&get, "FIRECRACKER_VCPUS", DEFAULT_VCPUS)?;
        if !(1..=MAX_VCPUS).contains(&vcpus) {
            return Err(err("FIRECRACKER_VCPUS"));
        }
        let mem_mib = num(&get, "FIRECRACKER_MEM_MIB", DEFAULT_MEM_MIB)?;
        if mem_mib < MIN_MEM_MIB {
            return Err(err("FIRECRACKER_MEM_MIB"));
        }
        let workspace_gib = num(&get, "FIRECRACKER_WORKSPACE_GIB", DEFAULT_WORKSPACE_GIB)?;
        if workspace_gib == 0 {
            return Err(err("FIRECRACKER_WORKSPACE_GIB"));
        }
        let caps = size::caps(&get, (vcpus, mem_mib, workspace_gib))?;
        Ok(Self {
            firecracker_bin: binary(&get, "FIRECRACKER_BIN")?,
            jailer,
            state_dir,
            image_dir: path(&get, "FIRECRACKER_IMAGE_DIR")?,
            archive_dir,
            vcpus,
            mem_mib,
            workspace_gib,
            shared_gib: super::shared_disk::size_gib(&get)?,
            caps,
            network,
            boot_args: get("FIRECRACKER_BOOT_ARGS").unwrap_or_else(|| DEFAULT_BOOT_ARGS.into()),
            relays: Box::new(relays(&get)?),
            issuer: Box::new(issuer(&get)?),
            grow_timeout_secs: u32::try_from(super::grow::GROW_TIMEOUT_SECS).unwrap_or(u32::MAX),
        })
    }

    /// How long a workspace grow may take.
    #[must_use]
    pub fn grow_timeout(&self) -> std::time::Duration {
        std::time::Duration::from_secs(self.grow_timeout_secs.into())
    }

    /// File name of the Firecracker binary; the jailer names the chroot directory after it.
    #[must_use]
    pub fn exec_name(&self) -> &str {
        self.firecracker_bin
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("firecracker")
    }
}

pub(super) fn err(key: &str) -> ConfigError {
    ConfigError(key.to_string())
}

/// A required absolute path without `.`/`..` components, so prefix checks are sound.
fn path(get: &impl Fn(&str) -> Option<String>, key: &str) -> Result<PathBuf, ConfigError> {
    let p = PathBuf::from(get(key).ok_or_else(|| err(key))?);
    let normal = p
        .components()
        .all(|c| matches!(c, Component::RootDir | Component::Normal(_)));
    if p.is_absolute() && normal {
        Ok(p)
    } else {
        Err(err(key))
    }
}

/// A binary path: [`path`] with a UTF-8 file name.
fn binary(get: &impl Fn(&str) -> Option<String>, key: &str) -> Result<PathBuf, ConfigError> {
    let p = path(get, key)?;
    match p.file_name().and_then(|n| n.to_str()) {
        Some(_) => Ok(p),
        None => Err(err(key)),
    }
}

pub(super) fn num<T: std::str::FromStr>(
    get: &impl Fn(&str) -> Option<String>,
    key: &str,
    default: T,
) -> Result<T, ConfigError> {
    get(key).map_or(Ok(default), |v| v.parse().map_err(|_| err(key)))
}

/// The relay targets read from the environment: the egress proxy (which needs
/// `COMPUTER_TLS_*`, [`EgressTarget::from_lookup`]) and the object store
/// ([`object_store_addr`]). The sync target is the binary's to set.
fn relays(get: &impl Fn(&str) -> Option<String>) -> Result<RelayTargets, ConfigError> {
    Ok(RelayTargets {
        sync: None,
        egress_proxy: addr(get, "FIRECRACKER_EGRESS_PROXY_ADDR")?
            .map(|a| EgressTarget::from_lookup(a, get))
            .transpose()?,
        object_store: object_store_addr(get)?,
    })
}

/// The issuer CA paths (`VM_ISSUER_CA_CERT`, `VM_ISSUER_CA_KEY`) and the trust bundle
/// (`COMPUTER_TLS_BUNDLE`), all required, and the optional VM CA certificate.
fn issuer(get: &impl Fn(&str) -> Option<String>) -> Result<IssuerCa, ConfigError> {
    Ok(IssuerCa {
        cert: path(get, "VM_ISSUER_CA_CERT")?,
        key: path(get, "VM_ISSUER_CA_KEY")?,
        bundle: path(get, "COMPUTER_TLS_BUNDLE")?,
        vm_ca_cert: vm_ca_cert(get)?,
        extra_ca_certs: extra_ca_certs(get)?,
    })
}

/// The optional `COMPUTER_VM_CA_CERT`: an absolute path to a file holding one PEM certificate.
fn vm_ca_cert(get: &impl Fn(&str) -> Option<String>) -> Result<Option<PathBuf>, ConfigError> {
    const KEY: &str = "COMPUTER_VM_CA_CERT";
    if get(KEY).is_none() {
        return Ok(None);
    }
    let file = path(get, KEY)?;
    let pem = std::fs::read_to_string(&file).map_err(|_| err(KEY))?;
    ca_certificate_pem(&pem).ok_or_else(|| err(KEY))?;
    Ok(Some(file))
}

/// The optional `COMPUTER_VM_EXTRA_CA_CERTS`: an absolute path to a file holding one or more PEM
/// CA certificates ([`ca_certificates_pem`]).
fn extra_ca_certs(get: &impl Fn(&str) -> Option<String>) -> Result<Option<PathBuf>, ConfigError> {
    const KEY: &str = "COMPUTER_VM_EXTRA_CA_CERTS";
    if get(KEY).is_none() {
        return Ok(None);
    }
    let file = path(get, KEY)?;
    let pem = std::fs::read_to_string(&file).map_err(|_| err(KEY))?;
    ca_certificates_pem(&pem).ok_or_else(|| err(KEY))?;
    Ok(Some(file))
}

/// A fresh PEM block holding `der`, built from the bytes alone: the `BEGIN CERTIFICATE` line, the
/// standard base64 of `der` in lines of 64 columns, the `END CERTIFICATE` line, each ending in a
/// newline. No text of the file the certificate came from is part of it.
fn certificate_block(der: &[u8]) -> String {
    use base64::Engine;
    const COLUMNS: usize = 64;
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    let mut out = String::with_capacity(b64.len() + b64.len() / COLUMNS + 64);
    out.push_str("-----BEGIN CERTIFICATE-----\n");
    for line in b64.as_bytes().chunks(COLUMNS) {
        // Base64 output is ASCII, so every chunk is valid UTF-8.
        out.push_str(std::str::from_utf8(line).unwrap_or_default());
        out.push('\n');
    }
    out.push_str("-----END CERTIFICATE-----\n");
    out
}

/// The DER of every PEM block in `pem`, or `None` when any block is not exactly one X.509
/// certificate: a block of another type (a private key above all), one with text on its `BEGIN`
/// line, one with any `-----` line inside it (an early `END` line, a nested `BEGIN`), one that
/// is unterminated, one whose bytes do not parse as a certificate, or one with bytes after the
/// certificate. `None` too when `pem` holds no block. Text outside the blocks is skipped.
fn certificate_ders(pem: &str) -> Option<Vec<Vec<u8>>> {
    const BEGIN: &str = "-----BEGIN ";
    const CERT_BEGIN: &str = "-----BEGIN CERTIFICATE-----";
    const CERT_END: &str = "-----END CERTIFICATE-----";
    let mut ders = Vec::new();
    let mut rest = pem;
    while let Some(start) = rest.find(BEGIN) {
        let tail = &rest[start..];
        let end = tail.find(CERT_END)? + CERT_END.len();
        let block = &tail[..end];
        let body = block.strip_prefix(CERT_BEGIN)?;
        // The header line carries nothing but its dashes: what follows `BEGIN CERTIFICATE-----`
        // up to the first line break is empty (H3), and no `-----` appears before the real
        // `END` line (H2, a nested block).
        let body = body
            .strip_prefix("\r\n")
            .or_else(|| body.strip_prefix('\n'))?;
        let body = body.strip_suffix(CERT_END)?;
        if body.contains("-----") {
            return None;
        }
        let (_, pem_block) = x509_parser::pem::parse_x509_pem(block.as_bytes()).ok()?;
        let (left, _) = x509_parser::parse_x509_certificate(&pem_block.contents).ok()?;
        // Bytes after the certificate (H1) would be written to the drive: refuse them.
        if !left.is_empty() {
            return None;
        }
        ders.push(pem_block.contents);
        rest = &tail[end..];
    }
    (!ders.is_empty()).then_some(ders)
}

/// A fresh PEM block ([`certificate_block`]) for each of the certificates in `pem`, or `None`
/// when any block is not a CA certificate that parses ([`certificate_ders`]; a non-CA certificate
/// too), or when `pem` holds more than [`MAX_EXTRA_CA_CERTS`] certificates or none. What is
/// returned is rebuilt from the parsed certificates alone, never copied from `pem`, so it is all
/// that may be written to a guest's drive.
#[must_use]
pub fn ca_certificates_pem(pem: &str) -> Option<String> {
    let ders = certificate_ders(pem)?;
    if ders.len() > MAX_EXTRA_CA_CERTS {
        return None;
    }
    let mut out = String::new();
    for der in &ders {
        if !certificate_is_ca(der)? {
            return None;
        }
        out.push_str(&certificate_block(der));
    }
    Some(out)
}

/// A fresh PEM block ([`certificate_block`]) for each of the certificates in `pem`, or `None`
/// when any block is not exactly one X.509 certificate that parses ([`certificate_ders`]: a
/// private key above all, a block of another type, an unterminated one, bytes after the
/// certificate, text on a `BEGIN` line or an early `END` line) or `pem` holds no block at all.
/// Unlike [`ca_certificates_pem`] it asks nothing of the certificates themselves (not that they
/// are CAs, no count limit): it is the filter for the two files copied to a guest's config drive,
/// the issuer certificate and the trust bundle, which no key may reach. What is returned is
/// rebuilt from the parsed certificates alone, never copied from `pem`, so it is all that may be
/// written to the drive.
#[must_use]
pub fn certificates_pem(pem: &str) -> Option<String> {
    let ders = certificate_ders(pem)?;
    Some(ders.iter().map(|der| certificate_block(der)).collect())
}

/// The one PEM certificate in `pem`, rebuilt as a fresh PEM block ([`certificate_block`]), or
/// `None` when `pem` holds anything else: a second block (a private key above all), a block of
/// another type, or a certificate that does not parse ([`certificate_ders`]). What is returned
/// is rebuilt from the parsed certificate alone, never copied from `pem`, so it is all that may
/// be written to a guest's drive.
#[must_use]
pub fn ca_certificate_pem(pem: &str) -> Option<String> {
    let mut ders = certificate_ders(pem)?;
    let der = ders.pop().filter(|_| ders.is_empty())?;
    // Only that it converts is asked, not that it is a CA (as before).
    certificate_is_ca(&der)?;
    Some(certificate_block(&der))
}

/// Whether the DER certificate is a CA by its basicConstraints, or `None` when it does not parse
/// or holds a field rcgen 0.13 could not convert (see [`service_kit::ca_cert`]).
fn certificate_is_ca(der: &[u8]) -> Option<bool> {
    service_kit::ca_cert::is_ca(der).ok()
}

/// The object-store target, the first one set of: `FIRECRACKER_OBJECT_STORE_ADDR`, the host
/// and port of `SHARED_FILES_S3_PUBLIC_ENDPOINT`, the host and port of
/// `SHARED_FILES_S3_ENDPOINT`. The guest sends the Host/SNI of its presigned URL unchanged, and
/// those URLs name the public endpoint when there is one, so the relay has to reach that host
/// rather than the runtime's internal one. Only the value used is validated.
fn object_store_addr(get: &impl Fn(&str) -> Option<String>) -> Result<Option<String>, ConfigError> {
    if let Some(a) = addr(get, "FIRECRACKER_OBJECT_STORE_ADDR")? {
        return Ok(Some(a));
    }
    if let Some(a) = endpoint_addr(get, "SHARED_FILES_S3_PUBLIC_ENDPOINT")? {
        return Ok(Some(a));
    }
    endpoint_addr(get, "SHARED_FILES_S3_ENDPOINT")
}

/// An optional `host:port` value ([`is_host_port`]).
fn addr(get: &impl Fn(&str) -> Option<String>, key: &str) -> Result<Option<String>, ConfigError> {
    match get(key) {
        Some(v) if is_host_port(&v) => Ok(Some(v)),
        Some(_) => Err(err(key)),
        None => Ok(None),
    }
}

/// The `host:port` of an optional `http`/`https` URL, the port defaulting by scheme. The URL
/// is the bare endpoint the presigner signs against: a path other than `/`, a query or a
/// fragment is refused rather than dropped.
fn endpoint_addr(
    get: &impl Fn(&str) -> Option<String>,
    key: &str,
) -> Result<Option<String>, ConfigError> {
    let Some(v) = get(key) else {
        return Ok(None);
    };
    let url = reqwest::Url::parse(&v).map_err(|_| err(key))?;
    let bare = matches!(url.path(), "" | "/") && url.query().is_none() && url.fragment().is_none();
    if !matches!(url.scheme(), "http" | "https") || !bare {
        return Err(err(key));
    }
    let addr = match (url.host_str(), url.port_or_known_default()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        _ => return Err(err(key)),
    };
    if is_host_port(&addr) {
        Ok(Some(addr))
    } else {
        Err(err(key))
    }
}

/// Whether `v` is `host:port`: a DNS name, an IPv4 address or a bracketed IPv6 address, and a
/// port from 1 to 65535. An unspecified address (`0.0.0.0`, `[::]`) is refused: it names no
/// host a relay could connect to.
#[must_use]
pub fn is_host_port(v: &str) -> bool {
    let Some((host, port)) = v.rsplit_once(':') else {
        return false;
    };
    let port_ok =
        port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok_and(|p| p > 0);
    let host_ok = match host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
        Some(v6) => v6.parse::<Ipv6Addr>().is_ok_and(|a| !a.is_unspecified()),
        None => host
            .parse::<Ipv4Addr>()
            .map_or_else(|_| is_dns_name(host), |a| !a.is_unspecified()),
    };
    port_ok && host_ok
}

/// Dot-separated labels of letters, digits and inner hyphens; the last one not all digits
/// (that would be a malformed IPv4 address). One trailing dot (an absolute name) is allowed,
/// as the presigner allows it.
fn is_dns_name(host: &str) -> bool {
    let host = host.strip_suffix('.').unwrap_or(host);
    let label = |l: &str| {
        (1..=MAX_DNS_LABEL_LEN).contains(&l.len())
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    let last = host.rsplit('.').next().unwrap_or(host);
    host.len() <= MAX_DNS_NAME_LEN
        && host.split('.').all(label)
        && !last.bytes().all(|b| b.is_ascii_digit())
}

fn jailer(get: &impl Fn(&str) -> Option<String>) -> Result<Option<Jailer>, ConfigError> {
    let id = |key: &str| get(key).map(|v| v.parse::<u32>().map_err(|_| err(key)));
    let uid = id("FIRECRACKER_JAILER_UID").transpose()?;
    let gid = id("FIRECRACKER_JAILER_GID").transpose()?;
    if get("FIRECRACKER_JAILER_BIN").is_none() {
        return match (uid, gid) {
            (None, None) => Ok(None),
            (Some(_), _) => Err(err("FIRECRACKER_JAILER_UID")),
            (None, Some(_)) => Err(err("FIRECRACKER_JAILER_GID")),
        };
    }
    Ok(Some(Jailer {
        bin: binary(get, "FIRECRACKER_JAILER_BIN")?,
        uid: uid.ok_or_else(|| err("FIRECRACKER_JAILER_UID"))?,
        gid: gid.ok_or_else(|| err("FIRECRACKER_JAILER_GID"))?,
    }))
}

#[cfg(test)]
#[path = "config_tests.rs"]
pub(crate) mod tests;
