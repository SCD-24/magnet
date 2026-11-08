//! Throwaway CA and SPIFFE SVID generation for tests (feature `test-certs`).

use rcgen::{
    BasicConstraints, Certificate, CertificateParams, ExtendedKeyUsagePurpose, Ia5String, IsCa,
    KeyPair, SanType,
};

/// DNS name placed on every generated SVID so TLS hostname checks pass locally.
pub const TEST_DNS_NAME: &str = "localhost";

/// A PEM-encoded certificate and its private key.
pub struct TestSvid {
    /// Certificate chain in PEM.
    pub cert_pem: String,
    /// Private key in PEM.
    pub key_pem: String,
}

/// A self-signed certificate authority able to issue SVIDs.
pub struct TestCa {
    cert: Certificate,
    key: KeyPair,
}

impl TestCa {
    /// Generates a fresh CA.
    ///
    /// # Panics
    /// Panics if certificate generation fails.
    #[must_use]
    pub fn new() -> Self {
        let mut params = CertificateParams::new(vec![]).expect("ca params");
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let key = KeyPair::generate().expect("ca key");
        let cert = params.self_signed(&key).expect("ca cert");
        Self { cert, key }
    }

    /// The CA certificate in PEM (the trust bundle).
    #[must_use]
    pub fn ca_pem(&self) -> String {
        self.cert.pem()
    }

    /// The CA private key in PEM.
    #[must_use]
    pub fn key_pem(&self) -> String {
        self.key.serialize_pem()
    }

    /// Issues a client+server SVID carrying `spiffe_uri` as its URI SAN.
    ///
    /// # Panics
    /// Panics if `spiffe_uri` is not valid IA5 or signing fails.
    #[must_use]
    pub fn issue(&self, spiffe_uri: &str) -> TestSvid {
        self.issue_with_uris(&[spiffe_uri])
    }

    /// Issues a client+server SVID carrying every entry of `uris` as a URI SAN.
    ///
    /// # Panics
    /// Panics if a URI is not valid IA5 or signing fails.
    #[must_use]
    pub fn issue_with_uris(&self, uris: &[&str]) -> TestSvid {
        let names = vec![TEST_DNS_NAME.to_string()];
        let mut params = CertificateParams::new(names).expect("params");
        for uri in uris {
            params.subject_alt_names.push(SanType::URI(
                Ia5String::try_from((*uri).to_string()).expect("ia5 uri"),
            ));
        }
        params.extended_key_usages = vec![
            ExtendedKeyUsagePurpose::ServerAuth,
            ExtendedKeyUsagePurpose::ClientAuth,
        ];
        let key = KeyPair::generate().expect("svid key");
        let cert = params
            .signed_by(&key, &self.cert, &self.key)
            .expect("svid cert");
        TestSvid {
            cert_pem: cert.pem(),
            key_pem: key.serialize_pem(),
        }
    }
}

/// A fresh self-signed CA as `(certificate PEM, private key PEM)`.
///
/// # Panics
/// Panics if certificate generation fails.
#[must_use]
pub fn self_signed_pems() -> (String, String) {
    let ca = TestCa::new();
    (ca.ca_pem(), ca.key_pem())
}

impl Default for TestCa {
    fn default() -> Self {
        Self::new()
    }
}
