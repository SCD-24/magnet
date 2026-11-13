//! The CA that signs per-host leaf certificates for TLS interception.

use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rcgen::{
    CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
    KeyUsagePurpose,
};
use rustls::crypto::{ring, CryptoProvider};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::sign::CertifiedKey;
use rustls::ServerConfig;
use tokio::time::Instant;

use super::{VM_CA_CERT_ENV, VM_CA_KEY_ENV};

/// Time a leaf is valid for, backdating included.
const LEAF_VALIDITY: Duration = Duration::from_hours(24);
/// A leaf starts this long before minting, for guests whose clock lags.
const LEAF_BACKDATE: Duration = Duration::from_mins(5);
/// A cached leaf is replaced after this long, so one handed out always has
/// hours left.
pub const LEAF_RENEW_AFTER: Duration = Duration::from_hours(12);
/// Most leaves kept in memory.
pub const MAX_LEAVES: usize = 1024;
/// The only ALPN protocol offered to the guest.
const ALPN_HTTP1: &[u8] = b"http/1.1";

struct CachedLeaf {
    config: Arc<ServerConfig>,
    minted: Instant,
}

/// A freshly signed leaf.
pub(super) struct Minted {
    /// The leaf certificate.
    #[cfg(test)]
    pub(super) der: CertificateDer<'static>,
    config: Arc<ServerConfig>,
}

/// The loaded CA and its bounded leaf cache.
pub struct VmCa {
    issuer: Issuer<'static, KeyPair>,
    leaves: Mutex<HashMap<String, CachedLeaf>>,
}

impl fmt::Debug for VmCa {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VmCa")
            .field("key", &"<redacted>")
            .finish_non_exhaustive()
    }
}

fn provider() -> CryptoProvider {
    ring::default_provider()
}

fn read_pem(env: &str, path: &str) -> Result<String, String> {
    fs::read_to_string(path).map_err(|e| format!("{env}: cannot read {path}: {e}"))
}

/// Whether the certificate is a CA by its basicConstraints; one rcgen 0.13 could not convert
/// (a `pathLenConstraint` above 255, a subject alternative name it had no type for, ...) is an
/// error.
fn is_ca(cert: &CertificateDer<'_>) -> Result<bool, String> {
    service_kit::ca_cert::is_ca(cert).map_err(|e| format!("{VM_CA_CERT_ENV}: {e}"))
}

/// Refuses a key that is not the certificate's: leaves signed with it would
/// not verify, and only guests would notice.
fn check_pair(cert_pem: &str, key_pem: &str) -> Result<(), String> {
    let cert = CertificateDer::from_pem_slice(cert_pem.as_bytes())
        .map_err(|_| format!("{VM_CA_CERT_ENV}: invalid certificate PEM"))?;
    let key = PrivateKeyDer::from_pem_slice(key_pem.as_bytes())
        .map_err(|_| format!("{VM_CA_KEY_ENV}: invalid key PEM"))?;
    CertifiedKey::from_der(vec![cert], key, &provider())
        .map(|_| ())
        .map_err(|e| format!("{VM_CA_KEY_ENV}: not usable with {VM_CA_CERT_ENV}: {e}"))
}

impl VmCa {
    /// Reads the CA paths through `get`; both blank or unset means no CA.
    ///
    /// # Errors
    /// Only one of the two set, or a CA [`Self::from_pem`] refuses.
    pub fn from_vars(get: &dyn Fn(&str) -> Option<String>) -> Result<Option<Self>, String> {
        let set = |key: &str| get(key).filter(|v| !v.trim().is_empty());
        match (set(VM_CA_CERT_ENV), set(VM_CA_KEY_ENV)) {
            (None, None) => Ok(None),
            (Some(cert), Some(key)) => {
                let cert_pem = read_pem(VM_CA_CERT_ENV, &cert)?;
                let key_pem = read_pem(VM_CA_KEY_ENV, &key)?;
                Self::from_pem(&cert_pem, &key_pem).map(Some)
            }
            _ => Err(format!(
                "{VM_CA_CERT_ENV} and {VM_CA_KEY_ENV} must be set together"
            )),
        }
    }

    /// Loads a CA certificate and its PKCS#8 key.
    ///
    /// # Errors
    /// Invalid PEM, a key that does not match, or a certificate that is no CA.
    pub fn from_pem(cert_pem: &str, key_pem: &str) -> Result<Self, String> {
        check_pair(cert_pem, key_pem)?;
        let key = KeyPair::from_pem(key_pem).map_err(|e| format!("{VM_CA_KEY_ENV}: {e}"))?;
        let der = CertificateDer::from_pem_slice(cert_pem.as_bytes())
            .map_err(|_| format!("{VM_CA_CERT_ENV}: invalid certificate PEM"))?;
        if !is_ca(&der)? {
            return Err(format!("{VM_CA_CERT_ENV}: not a CA certificate"));
        }
        let issuer =
            Issuer::from_ca_cert_der(&der, key).map_err(|e| format!("{VM_CA_CERT_ENV}: {e}"))?;
        Ok(Self {
            issuer,
            leaves: Mutex::default(),
        })
    }

    /// A TLS server config with a leaf for exactly `host`, reused until
    /// [`LEAF_RENEW_AFTER`].
    ///
    /// # Errors
    /// Signing failed.
    pub fn server_config(&self, host: &str) -> Result<Arc<ServerConfig>, String> {
        let mut leaves = self.leaves.lock().unwrap_or_else(PoisonError::into_inner);
        let now = Instant::now();
        let fresh = leaves
            .get(host)
            .filter(|l| now.duration_since(l.minted) < LEAF_RENEW_AFTER);
        if let Some(leaf) = fresh {
            return Ok(leaf.config.clone());
        }
        let config = self.mint(host)?.config;
        if leaves.len() >= MAX_LEAVES && !leaves.contains_key(host) {
            evict_oldest(&mut leaves);
        }
        let cached = CachedLeaf {
            config: config.clone(),
            minted: now,
        };
        leaves.insert(host.to_owned(), cached);
        Ok(config)
    }

    pub(super) fn mint(&self, host: &str) -> Result<Minted, String> {
        let key = KeyPair::generate().map_err(|e| format!("leaf key: {e}"))?;
        let cert = leaf_params(host, SystemTime::now())?
            .signed_by(&key, &self.issuer)
            .map_err(|e| format!("leaf certificate: {e}"))?;
        let pkcs8 = PrivatePkcs8KeyDer::from(key.serialize_der());
        let config = tls_config(cert.der().clone(), pkcs8.into())?;
        Ok(Minted {
            #[cfg(test)]
            der: cert.der().clone(),
            config,
        })
    }

    /// Leaves currently cached.
    #[cfg(test)]
    pub(super) fn cached_leaves(&self) -> usize {
        self.leaves
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .len()
    }
}

fn evict_oldest(leaves: &mut HashMap<String, CachedLeaf>) {
    let oldest = leaves
        .iter()
        .min_by_key(|(_, leaf)| leaf.minted)
        .map(|(host, _)| host.clone());
    if let Some(host) = oldest {
        leaves.remove(&host);
    }
}

fn leaf_params(host: &str, now: SystemTime) -> Result<CertificateParams, String> {
    let mut params =
        CertificateParams::new(vec![host.to_owned()]).map_err(|e| format!("leaf names: {e}"))?;
    params.distinguished_name = DistinguishedName::new();
    params.distinguished_name.push(DnType::CommonName, host);
    params.is_ca = IsCa::ExplicitNoCa;
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    params.use_authority_key_identifier_extension = true;
    let since = now
        .duration_since(UNIX_EPOCH)
        .map_err(|e| format!("clock: {e}"))?;
    let whole = Duration::from_secs(since.as_secs());
    // rcgen's own epoch, so this crate needs no direct `time` dependency.
    params.not_before = rcgen::date_time_ymd(1970, 1, 1) + whole - LEAF_BACKDATE;
    params.not_after = params.not_before + LEAF_VALIDITY;
    Ok(params)
}

fn tls_config(
    leaf: CertificateDer<'static>,
    key: PrivateKeyDer<'static>,
) -> Result<Arc<ServerConfig>, String> {
    let mut config = ServerConfig::builder_with_provider(Arc::new(provider()))
        .with_safe_default_protocol_versions()
        .and_then(|b| b.with_no_client_auth().with_single_cert(vec![leaf], key))
        .map_err(|e| format!("leaf TLS config: {e}"))?;
    config.alpn_protocols = vec![ALPN_HTTP1.to_vec()];
    Ok(Arc::new(config))
}
