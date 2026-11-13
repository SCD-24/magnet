//! Throwaway CA and SPIFFE SVID generation for tests (feature `test-certs`).

use rcgen::string::Ia5String;
use rcgen::{
    BasicConstraints, CertificateParams, CertifiedIssuer, ExtendedKeyUsagePurpose, IsCa, KeyPair,
    SanType,
};

/// DNS name placed on every generated SVID so TLS hostname checks pass locally.
pub const TEST_DNS_NAME: &str = "localhost";

/// A VM CA certificate made as `scripts/dev-all-tls-vm-ca.mjs` and `deploy/ci/seed-vault.sh`
/// make it (`openssl req -x509`, ECDSA P-256, critical `CA:TRUE`, critical
/// `keyCertSign,cRLSign`), fixed so tests see exactly what openssl emits.
pub const OPENSSL_VM_CA_CERT_PEM: &str = include_str!("fixtures/openssl-vm-ca.crt");
/// The PKCS#8 key of [`OPENSSL_VM_CA_CERT_PEM`]; a test fixture, trusted nowhere.
pub const OPENSSL_VM_CA_KEY_PEM: &str = include_str!("fixtures/openssl-vm-ca.key");

/// A PEM-encoded certificate and its private key.
pub struct TestSvid {
    /// Certificate chain in PEM.
    pub cert_pem: String,
    /// Private key in PEM.
    pub key_pem: String,
}

/// A self-signed certificate authority able to issue SVIDs.
pub struct TestCa {
    issuer: CertifiedIssuer<'static, KeyPair>,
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
        let issuer = CertifiedIssuer::self_signed(params, key).expect("ca cert");
        Self { issuer }
    }

    /// The CA certificate in PEM (the trust bundle).
    #[must_use]
    pub fn ca_pem(&self) -> String {
        self.issuer.pem()
    }

    /// The CA private key in PEM.
    #[must_use]
    pub fn key_pem(&self) -> String {
        self.issuer.key().serialize_pem()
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
        let cert = params.signed_by(&key, &self.issuer).expect("svid cert");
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
