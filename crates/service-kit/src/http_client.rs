//! reqwest clients over rustls with the aws-lc-rs provider (hybrid key exchange first), trusting the bundled
//! Mozilla roots (`webpki-roots`) and never the OS store, so trust does not
//! depend on CA files in the runtime image. HTTP/1.1 only.

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use rustls::{ClientConfig, RootCertStore};

/// The only ALPN protocol offered: reqwest's `http2` feature is off.
const HTTP1_ALPN: &[u8] = b"http/1.1";

/// The bundled Mozilla roots.
#[must_use]
pub fn web_roots() -> RootCertStore {
    RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    }
}

/// TLS settings trusting exactly `roots`: the [`crate::tls_provider`] key exchange groups,
/// TLS 1.2 and 1.3, HTTP/1.1 ALPN.
///
/// # Panics
/// Never in practice: aws-lc-rs supports the default protocol versions. Also when
/// `MAGNET_TLS_KX` is invalid and `tls_provider::install_default` was not called first.
#[must_use]
pub fn tls_config(roots: RootCertStore) -> ClientConfig {
    let mut tls = ClientConfig::builder_with_provider(crate::tls_provider::provider())
        .with_safe_default_protocol_versions()
        .expect("aws-lc-rs supports the default TLS versions")
        .with_root_certificates(roots)
        .with_no_client_auth();
    tls.alpn_protocols = vec![HTTP1_ALPN.to_vec()];
    tls
}

/// A reqwest builder whose client trusts exactly `roots`.
pub fn builder_with_roots(roots: RootCertStore) -> reqwest::ClientBuilder {
    reqwest::Client::builder().tls_backend_preconfigured(tls_config(roots))
}

/// A reqwest builder whose client trusts the bundled Mozilla roots.
pub fn builder() -> reqwest::ClientBuilder {
    builder_with_roots(web_roots())
}

/// Why [`builder_trusting_env_ca`] refused the configured CA file.
#[derive(Debug)]
pub enum CaFileError {
    /// The file could not be read.
    Read(String, std::io::Error),
    /// The file holds no certificate, or a PEM block that is not a valid certificate.
    Invalid(String),
}

impl std::fmt::Display for CaFileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Read(path, e) => write!(f, "cannot read {path}: {e}"),
            Self::Invalid(path) => write!(f, "{path} holds no valid PEM certificate"),
        }
    }
}

impl std::error::Error for CaFileError {}

/// Roots holding exactly the certificates of the PEM file `path`.
fn roots_from_file(path: &str) -> Result<RootCertStore, CaFileError> {
    let pem = std::fs::read(path).map_err(|e| CaFileError::Read(path.to_string(), e))?;
    let mut roots = RootCertStore::empty();
    for der in CertificateDer::pem_slice_iter(&pem) {
        let der = der.map_err(|_| CaFileError::Invalid(path.to_string()))?;
        roots
            .add(der)
            .map_err(|_| CaFileError::Invalid(path.to_string()))?;
    }
    if roots.is_empty() {
        return Err(CaFileError::Invalid(path.to_string()));
    }
    Ok(roots)
}

/// A reqwest builder for a server with a private CA (Vault's dev-CA certificate in Compose).
///
/// When the environment variable `var` names a PEM file, the client trusts exactly the
/// certificates in that file and nothing else, so a public CA cannot vouch for the server. Unset
/// or blank keeps [`builder`] (the bundled Mozilla roots). A set but unreadable or invalid file is
/// an error: it never falls back to the public roots.
///
/// # Errors
/// [`CaFileError`] when the file named by `var` cannot be read or holds no valid certificate.
pub fn builder_trusting_env_ca(var: &str) -> Result<reqwest::ClientBuilder, CaFileError> {
    match std::env::var(var).ok().filter(|p| !p.trim().is_empty()) {
        None => Ok(builder()),
        Some(path) => Ok(builder_with_roots(roots_from_file(&path)?)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn web_roots_are_the_bundled_mozilla_set() {
        let roots = web_roots();
        assert!(!roots.is_empty());
        assert_eq!(roots.len(), webpki_roots::TLS_SERVER_ROOTS.len());
    }

    #[test]
    fn tls_config_offers_http1_only() {
        assert_eq!(
            tls_config(web_roots()).alpn_protocols,
            [HTTP1_ALPN.to_vec()]
        );
    }

    #[test]
    fn reqwest_accepts_the_preconfigured_tls() {
        assert!(builder().build().is_ok());
    }

    #[test]
    #[should_panic(expected = "No rustls crypto provider is configured")]
    fn a_client_built_without_this_module_fails_loudly() {
        let _ = reqwest::Client::builder().build();
    }
    fn write_pem(name: &str, body: &str) -> String {
        let path =
            std::env::temp_dir().join(format!("sk-http-client-{}-{name}", std::process::id()));
        std::fs::write(&path, body).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn roots_from_file_holds_exactly_the_file_certificates() {
        let (ca, _) = crate::test_certs::self_signed_pems();
        let path = write_pem("one.pem", &ca);
        assert_eq!(roots_from_file(&path).unwrap().len(), 1);
    }

    #[test]
    fn roots_from_file_refuses_a_file_without_a_certificate() {
        let path = write_pem("none.pem", "not a pem\n");
        assert!(matches!(
            roots_from_file(&path),
            Err(CaFileError::Invalid(_))
        ));
    }

    #[test]
    fn roots_from_file_refuses_a_broken_block() {
        let (ca, _) = crate::test_certs::self_signed_pems();
        let broken = ca.replace("MI", "M!");
        let path = write_pem("broken.pem", &broken);
        assert!(roots_from_file(&path).is_err());
    }

    #[test]
    fn roots_from_file_refuses_a_missing_file() {
        assert!(matches!(
            roots_from_file("/nonexistent/ca.pem"),
            Err(CaFileError::Read(..))
        ));
    }

    #[test]
    fn an_unset_or_blank_variable_keeps_the_public_roots() {
        assert!(builder_trusting_env_ca("SK_TEST_CA_UNSET_VAR").is_ok());
    }

    /// Handshakes `tls_config(roots)` against a server presenting a `localhost` cert issued by
    /// `server_ca`, over an in-memory pipe; true when the client accepts it.
    async fn handshake_ok(roots: RootCertStore, server_ca: &crate::test_certs::TestCa) -> bool {
        use rustls::pki_types::{PrivateKeyDer, ServerName};
        use rustls::ServerConfig;
        use tokio_rustls::{TlsAcceptor, TlsConnector};

        let svid = server_ca.issue("spiffe://magnet.local/vault");
        let chain: Vec<_> = CertificateDer::pem_slice_iter(svid.cert_pem.as_bytes())
            .collect::<Result<_, _>>()
            .unwrap();
        let key = PrivateKeyDer::from_pem_slice(svid.key_pem.as_bytes()).unwrap();
        let server = ServerConfig::builder_with_provider(crate::tls_provider::provider())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(chain, key)
            .unwrap();
        let (client_io, server_io) = tokio::io::duplex(16 * 1024);
        let acceptor = TlsAcceptor::from(Arc::new(server));
        let serve = tokio::spawn(async move { acceptor.accept(server_io).await.is_ok() });
        let connector = TlsConnector::from(Arc::new(tls_config(roots)));
        let name = ServerName::try_from("localhost").unwrap();
        let ok = connector.connect(name, client_io).await.is_ok();
        let _ = serve.await;
        ok
    }

    #[tokio::test]
    async fn roots_from_file_trust_their_ca_and_no_other() {
        let (ca, other) = (
            crate::test_certs::TestCa::new(),
            crate::test_certs::TestCa::new(),
        );
        let path = write_pem("trust.pem", &ca.ca_pem());
        assert!(handshake_ok(roots_from_file(&path).unwrap(), &ca).await);
        assert!(!handshake_ok(roots_from_file(&path).unwrap(), &other).await);
        // The public roots never vouch for a private CA.
        assert!(!handshake_ok(web_roots(), &ca).await);
    }
}
