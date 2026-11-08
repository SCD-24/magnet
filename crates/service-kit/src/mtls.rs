//! mTLS helpers: PEM-file config, tonic TLS configs and SPIFFE peer identity.

// `tonic::Status` is the mandated error type for `peer_spiffe_id`.
#![allow(clippy::result_large_err)]

use std::fmt;

use tonic::transport::{Certificate, ClientTlsConfig, Identity, ServerTlsConfig};
use tonic::{Request, Status};
use x509_parser::extensions::GeneralName;

/// The only trust domain accepted for peers.
pub const TRUST_DOMAIN: &str = "magnet.local";
/// URI scheme prefix of a SPIFFE ID.
const SPIFFE_SCHEME: &str = "spiffe://";
/// Path prefix of agent workloads.
const AGENT_PREFIX: &str = "/agent/";
/// Length of a ULID string.
const ULID_LEN: usize = 26;
/// Crockford base32 alphabet used by ULIDs.
const ULID_ALPHABET: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Errors loading mTLS configuration.
#[derive(Debug)]
pub enum MtlsError {
    /// A required environment variable is unset.
    MissingEnv(String),
    /// A PEM file could not be read.
    Read(String, std::io::Error),
}

impl fmt::Display for MtlsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingEnv(k) => write!(f, "missing environment variable {k}"),
            Self::Read(p, e) => write!(f, "cannot read {p}: {e}"),
        }
    }
}

impl std::error::Error for MtlsError {}

/// PEM material for mTLS: own certificate, private key and trust bundle.
#[derive(Clone)]
pub struct MtlsConfig {
    pub(crate) cert: String,
    pub(crate) key: String,
    pub(crate) bundle: String,
}

impl fmt::Debug for MtlsConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MtlsConfig").finish_non_exhaustive()
    }
}

fn read_env_file(key: &str) -> Result<String, MtlsError> {
    let path = std::env::var(key).map_err(|_| MtlsError::MissingEnv(key.to_string()))?;
    std::fs::read_to_string(&path).map_err(|e| MtlsError::Read(path, e))
}

impl MtlsConfig {
    /// Builds a config from in-memory PEM strings.
    #[must_use]
    pub fn from_pems(cert_pem: String, key_pem: String, bundle_pem: String) -> Self {
        Self {
            cert: cert_pem,
            key: key_pem,
            bundle: bundle_pem,
        }
    }

    /// Reads PEM files named by `<PREFIX>_TLS_CERT`, `<PREFIX>_TLS_KEY`, `<PREFIX>_TLS_BUNDLE`.
    pub fn from_env(prefix: &str) -> Result<Self, MtlsError> {
        Ok(Self::from_pems(
            read_env_file(&format!("{prefix}_TLS_CERT"))?,
            read_env_file(&format!("{prefix}_TLS_KEY"))?,
            read_env_file(&format!("{prefix}_TLS_BUNDLE"))?,
        ))
    }

    /// Server TLS config that requires client certificates signed by the bundle.
    #[must_use]
    pub fn server_tls(&self) -> ServerTlsConfig {
        ServerTlsConfig::new()
            .identity(Identity::from_pem(&self.cert, &self.key))
            .client_ca_root(Certificate::from_pem(&self.bundle))
    }

    /// Client TLS config presenting our identity and trusting the bundle for `domain`.
    #[must_use]
    pub fn client_tls(&self, domain: &str) -> ClientTlsConfig {
        ClientTlsConfig::new()
            .identity(Identity::from_pem(&self.cert, &self.key))
            .ca_certificate(Certificate::from_pem(&self.bundle))
            .domain_name(domain)
    }
}

/// Errors parsing a SPIFFE ID.
#[derive(Debug, PartialEq, Eq)]
pub enum SpiffeError {
    /// Not a `spiffe://<domain>/<path>` URI.
    Malformed(String),
    /// Trust domain is not [`TRUST_DOMAIN`].
    ForeignTrustDomain(String),
    /// Path is not `/agent/<ulid>`.
    NotAnAgent(String),
}

impl fmt::Display for SpiffeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Malformed(u) => write!(f, "malformed SPIFFE ID: {u}"),
            Self::ForeignTrustDomain(d) => write!(f, "foreign trust domain: {d}"),
            Self::NotAnAgent(p) => write!(f, "not a valid agent path: {p}"),
        }
    }
}

impl std::error::Error for SpiffeError {}

/// A validated SPIFFE ID in the `magnet.local` trust domain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpiffeId {
    path: String,
}

/// Whether `s` is a canonical uppercase ULID: 26 Crockford base32 characters, first one `0`-`7`.
#[must_use]
pub fn is_ulid(s: &str) -> bool {
    s.len() == ULID_LEN
        && s.chars().all(|c| ULID_ALPHABET.contains(c))
        && s.starts_with(|c: char| ('0'..='7').contains(&c))
}

/// A path segment is non-empty, not `.`/`..`, and uses only `[A-Za-z0-9._-]`.
fn is_valid_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && seg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

impl SpiffeId {
    /// Parses `spiffe://magnet.local/<path>`.
    pub fn parse(uri: &str) -> Result<Self, SpiffeError> {
        let rest = uri
            .strip_prefix(SPIFFE_SCHEME)
            .ok_or_else(|| SpiffeError::Malformed(uri.to_string()))?;
        if rest.contains(['?', '#']) {
            return Err(SpiffeError::Malformed(uri.to_string()));
        }
        let (domain, path) = rest
            .split_once('/')
            .ok_or_else(|| SpiffeError::Malformed(uri.to_string()))?;
        if domain != TRUST_DOMAIN {
            return Err(SpiffeError::ForeignTrustDomain(domain.to_string()));
        }
        if !path.split('/').all(is_valid_segment) {
            return Err(SpiffeError::Malformed(uri.to_string()));
        }
        Ok(Self {
            path: format!("/{path}"),
        })
    }

    /// The workload path, e.g. `/agent/<ulid>`.
    #[must_use]
    pub fn workload(&self) -> &str {
        &self.path
    }

    /// The agent ULID for `/agent/<ulid>` paths; errors otherwise.
    pub fn agent_id(&self) -> Result<&str, SpiffeError> {
        self.path
            .strip_prefix(AGENT_PREFIX)
            .filter(|id| is_ulid(id))
            .ok_or_else(|| SpiffeError::NotAnAgent(self.path.clone()))
    }
}

/// Returns the single URI SAN of a DER certificate (an SVID has exactly one).
pub(crate) fn single_uri_san(der: &[u8]) -> Result<String, Status> {
    let (_, cert) = x509_parser::parse_x509_certificate(der)
        .map_err(|_| Status::unauthenticated("unparseable peer certificate"))?;
    let san = cert
        .subject_alternative_name()
        .map_err(|_| Status::unauthenticated("bad SAN extension"))?
        .ok_or_else(|| Status::unauthenticated("no SAN extension"))?;
    let mut uris = san.value.general_names.iter().filter_map(|n| match n {
        GeneralName::URI(u) => Some(*u),
        _ => None,
    });
    match (uris.next(), uris.next()) {
        (Some(u), None) => Ok(u.to_string()),
        (None, _) => Err(Status::unauthenticated("no URI SAN")),
        _ => Err(Status::unauthenticated("multiple URI SANs")),
    }
}

/// Extracts the peer's SPIFFE ID from the leaf certificate's single URI SAN.
pub fn peer_spiffe_id<T>(request: &Request<T>) -> Result<SpiffeId, Status> {
    let certs = request
        .peer_certs()
        .ok_or_else(|| Status::unauthenticated("no peer certificate"))?;
    let der = certs
        .first()
        .ok_or_else(|| Status::unauthenticated("empty peer certificate chain"))?;
    let uri = single_uri_san(der.as_ref())?;
    SpiffeId::parse(&uri).map_err(|e| Status::unauthenticated(e.to_string()))
}
