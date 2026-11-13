//! reqwest clients over rustls with the ring provider, trusting the bundled
//! Mozilla roots (`webpki-roots`) and never the OS store, so trust does not
//! depend on CA files in the runtime image. HTTP/1.1 only.

use std::sync::Arc;

use rustls::crypto::ring;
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

/// TLS settings trusting exactly `roots`: ring, TLS 1.2 and 1.3, HTTP/1.1 ALPN.
///
/// # Panics
/// Never in practice: ring supports the default protocol versions.
#[must_use]
pub fn tls_config(roots: RootCertStore) -> ClientConfig {
    let mut tls = ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_safe_default_protocol_versions()
        .expect("ring supports the default TLS versions")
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
