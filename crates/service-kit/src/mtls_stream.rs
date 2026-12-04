//! Raw-stream mTLS on top of [`MtlsConfig`]: rustls configs and peer workload.

use std::fmt;
use std::sync::Arc;

use rustls::crypto::CryptoProvider;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::WebPkiClientVerifier;
use rustls::{ClientConfig, RootCertStore, ServerConfig};

use crate::mtls::{single_uri_san, MtlsConfig, SpiffeId};
use crate::tls_provider;

/// Errors building a raw-stream mTLS config. Messages never contain key material.
#[derive(Debug)]
pub enum MtlsStreamError {
    /// PEM input could not be used.
    Pem(&'static str),
    /// rustls refused the material.
    Tls(String),
}

impl fmt::Display for MtlsStreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Pem(what) => write!(f, "invalid mTLS PEM: {what}"),
            Self::Tls(why) => write!(f, "mTLS config rejected: {why}"),
        }
    }
}

impl std::error::Error for MtlsStreamError {}

fn tls_err(e: impl fmt::Display) -> MtlsStreamError {
    MtlsStreamError::Tls(e.to_string())
}

fn provider() -> Arc<CryptoProvider> {
    tls_provider::provider()
}

fn own_identity(
    mtls: &MtlsConfig,
) -> Result<(Vec<CertificateDer<'static>>, PrivateKeyDer<'static>), MtlsStreamError> {
    let chain = CertificateDer::pem_slice_iter(mtls.cert.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| MtlsStreamError::Pem("certificate"))?;
    if chain.is_empty() {
        return Err(MtlsStreamError::Pem("certificate"));
    }
    let key = PrivateKeyDer::from_pem_slice(mtls.key.as_bytes())
        .map_err(|_| MtlsStreamError::Pem("private key"))?;
    Ok((chain, key))
}

fn trust_roots(mtls: &MtlsConfig) -> Result<Arc<RootCertStore>, MtlsStreamError> {
    let mut roots = RootCertStore::empty();
    for der in CertificateDer::pem_slice_iter(mtls.bundle.as_bytes()) {
        let der = der.map_err(|_| MtlsStreamError::Pem("trust bundle"))?;
        roots.add(der).map_err(tls_err)?;
    }
    if roots.is_empty() {
        return Err(MtlsStreamError::Pem("trust bundle"));
    }
    Ok(Arc::new(roots))
}

/// Server config presenting our certificate and requiring a client certificate
/// that chains to the bundle.
///
/// # Errors
/// Unusable PEM, or material rustls refuses.
pub fn server_config(mtls: &MtlsConfig) -> Result<Arc<ServerConfig>, MtlsStreamError> {
    let (chain, key) = own_identity(mtls)?;
    let verifier = WebPkiClientVerifier::builder_with_provider(trust_roots(mtls)?, provider())
        .build()
        .map_err(tls_err)?;
    let config = ServerConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(tls_err)?
        .with_client_cert_verifier(verifier)
        .with_single_cert(chain, key)
        .map_err(tls_err)?;
    Ok(Arc::new(config))
}

/// Client config presenting our certificate and trusting only the bundle
/// (no system roots).
///
/// # Errors
/// Unusable PEM, or material rustls refuses.
pub fn client_config(mtls: &MtlsConfig) -> Result<Arc<ClientConfig>, MtlsStreamError> {
    let (chain, key) = own_identity(mtls)?;
    let config = ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(tls_err)?
        .with_root_certificates(trust_roots(mtls)?)
        .with_client_auth_cert(chain, key)
        .map_err(tls_err)?;
    Ok(Arc::new(config))
}

/// SPIFFE workload path (e.g. `/computer-runtime`) of the peer's leaf certificate.
/// `None` for no certificate, no or several URI SANs, or a foreign trust domain.
#[must_use]
pub fn peer_workload(certs: Option<&[CertificateDer<'_>]>) -> Option<String> {
    let leaf = certs?.first()?;
    let uri = single_uri_san(leaf.as_ref()).ok()?;
    SpiffeId::parse(&uri)
        .ok()
        .map(|id| id.workload().to_owned())
}
