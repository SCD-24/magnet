use rcgen::string::Ia5String;
use rcgen::{
    BasicConstraints, CertificateParams, CertifiedIssuer, DistinguishedName, DnType,
    ExtendedKeyUsagePurpose, IsCa, KeyPair, SanType,
};

pub const TEST_DNS_NAME: &str = "localhost";

pub const OPENSSL_VM_CA_CERT_PEM: &str = include_str!("fixtures/openssl-vm-ca.crt");
pub const OPENSSL_VM_CA_KEY_PEM: &str = include_str!("fixtures/openssl-vm-ca.key");

pub struct TestSvid {
    pub cert_pem: String,
    pub key_pem: String,
}

pub struct TestCa {
    issuer: CertifiedIssuer<'static, KeyPair>,
    chain_pem: String,
}

impl TestCa {
    #[must_use]
    pub fn new() -> Self {
        let mut params = CertificateParams::new(vec![]).expect("ca params");
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let key = KeyPair::generate().expect("ca key");
        let issuer = CertifiedIssuer::self_signed(params, key).expect("ca cert");
        Self {
            issuer,
            chain_pem: String::new(),
        }
    }

    #[must_use]
    pub fn intermediate(&self, common_name: &str) -> Self {
        let mut params = CertificateParams::new(vec![]).expect("intermediate params");
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params.distinguished_name = DistinguishedName::new();
        params
            .distinguished_name
            .push(DnType::CommonName, common_name);
        let key = KeyPair::generate().expect("intermediate key");
        let issuer =
            CertifiedIssuer::signed_by(params, key, &self.issuer).expect("intermediate cert");
        let chain_pem = issuer.pem() + &self.chain_pem;
        Self { issuer, chain_pem }
    }

    #[must_use]
    pub fn ca_pem(&self) -> String {
        self.issuer.pem()
    }

    #[must_use]
    pub fn key_pem(&self) -> String {
        self.issuer.key().serialize_pem()
    }

    #[must_use]
    pub fn issue(&self, spiffe_uri: &str) -> TestSvid {
        self.issue_with_uris(&[spiffe_uri])
    }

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
            cert_pem: cert.pem() + &self.chain_pem,
            key_pem: key.serialize_pem(),
        }
    }
}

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
