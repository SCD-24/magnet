use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Component, PathBuf};

use super::relay_tls::EgressTarget;
use super::transport::{EGRESS_PROXY_PORT, OBJECT_STORE_PORT, SYNC_PORT};
use crate::config::ConfigError;

const MAX_DNS_NAME_LEN: usize = 253;
const MAX_DNS_LABEL_LEN: usize = 63;
pub(crate) const MAX_EXTRA_CA_CERTS: usize = 32;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RelayTargets {
    pub sync: Option<String>,
    pub egress_proxy: Option<EgressTarget>,
    pub object_store: Option<String>,
}

impl RelayTargets {
    #[must_use]
    pub fn by_port(&self) -> Vec<(u32, &str)> {
        [
            (SYNC_PORT, self.sync.as_deref()),
            (
                EGRESS_PROXY_PORT,
                self.egress_proxy.as_ref().map(EgressTarget::addr),
            ),
            (OBJECT_STORE_PORT, self.object_store.as_deref()),
        ]
        .into_iter()
        .filter_map(|(port, target)| target.map(|t| (port, t)))
        .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IssuerCa {
    pub cert: PathBuf,
    pub key: PathBuf,
    pub bundle: PathBuf,
    pub vm_ca_cert: Option<PathBuf>,
    pub extra_ca_certs: Option<PathBuf>,
}

pub(crate) fn err(key: &str) -> ConfigError {
    ConfigError(key.to_string())
}

pub(crate) fn path(
    get: &impl Fn(&str) -> Option<String>,
    key: &str,
) -> Result<PathBuf, ConfigError> {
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

pub(crate) fn binary(
    get: &impl Fn(&str) -> Option<String>,
    key: &str,
) -> Result<PathBuf, ConfigError> {
    let p = path(get, key)?;
    match p.file_name().and_then(|n| n.to_str()) {
        Some(_) => Ok(p),
        None => Err(err(key)),
    }
}

pub(crate) fn num<T: std::str::FromStr>(
    get: &impl Fn(&str) -> Option<String>,
    key: &str,
    default: T,
) -> Result<T, ConfigError> {
    get(key).map_or(Ok(default), |v| v.parse().map_err(|_| err(key)))
}

pub(crate) fn relays(get: &impl Fn(&str) -> Option<String>) -> Result<RelayTargets, ConfigError> {
    Ok(RelayTargets {
        sync: None,
        egress_proxy: addr(get, "FIRECRACKER_EGRESS_PROXY_ADDR")?
            .map(|a| EgressTarget::from_lookup(a, get))
            .transpose()?,
        object_store: object_store_addr(get)?,
    })
}

pub(crate) fn issuer(get: &impl Fn(&str) -> Option<String>) -> Result<IssuerCa, ConfigError> {
    Ok(IssuerCa {
        cert: path(get, "VM_ISSUER_CA_CERT")?,
        key: path(get, "VM_ISSUER_CA_KEY")?,
        bundle: path(get, "COMPUTER_TLS_BUNDLE")?,
        vm_ca_cert: vm_ca_cert(get)?,
        extra_ca_certs: extra_ca_certs(get)?,
    })
}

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

fn certificate_block(der: &[u8]) -> String {
    use base64::Engine;
    const COLUMNS: usize = 64;
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    let mut out = String::with_capacity(b64.len() + b64.len() / COLUMNS + 64);
    out.push_str("-----BEGIN CERTIFICATE-----\n");
    for line in b64.as_bytes().chunks(COLUMNS) {
        out.push_str(std::str::from_utf8(line).unwrap_or_default());
        out.push('\n');
    }
    out.push_str("-----END CERTIFICATE-----\n");
    out
}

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
        let body = body
            .strip_prefix("\r\n")
            .or_else(|| body.strip_prefix('\n'))?;
        let body = body.strip_suffix(CERT_END)?;
        if body.contains("-----") {
            return None;
        }
        let (_, pem_block) = x509_parser::pem::parse_x509_pem(block.as_bytes()).ok()?;
        let (left, _) = x509_parser::parse_x509_certificate(&pem_block.contents).ok()?;
        if !left.is_empty() {
            return None;
        }
        ders.push(pem_block.contents);
        rest = &tail[end..];
    }
    (!ders.is_empty()).then_some(ders)
}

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

#[must_use]
pub fn certificates_pem(pem: &str) -> Option<String> {
    let ders = certificate_ders(pem)?;
    Some(ders.iter().map(|der| certificate_block(der)).collect())
}

#[must_use]
pub fn ca_certificate_pem(pem: &str) -> Option<String> {
    let mut ders = certificate_ders(pem)?;
    let der = ders.pop().filter(|_| ders.is_empty())?;
    certificate_is_ca(&der)?;
    Some(certificate_block(&der))
}

fn certificate_is_ca(der: &[u8]) -> Option<bool> {
    service_kit::ca_cert::is_ca(der).ok()
}

fn object_store_addr(get: &impl Fn(&str) -> Option<String>) -> Result<Option<String>, ConfigError> {
    if let Some(a) = addr(get, "FIRECRACKER_OBJECT_STORE_ADDR")? {
        return Ok(Some(a));
    }
    if let Some(a) = endpoint_addr(get, "SHARED_FILES_S3_PUBLIC_ENDPOINT")? {
        return Ok(Some(a));
    }
    endpoint_addr(get, "SHARED_FILES_S3_ENDPOINT")
}

fn addr(get: &impl Fn(&str) -> Option<String>, key: &str) -> Result<Option<String>, ConfigError> {
    match get(key) {
        Some(v) if is_host_port(&v) => Ok(Some(v)),
        Some(_) => Err(err(key)),
        None => Ok(None),
    }
}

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

#[cfg(test)]
#[path = "config_tests.rs"]
pub(crate) mod tests;
