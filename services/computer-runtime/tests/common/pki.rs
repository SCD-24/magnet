use computer_runtime::driver::firecracker::identity::VM_SPIFFE_PREFIX;
use computer_runtime::peer_issuer::{self, PeerCheckedServer, PeerIssuer};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tonic::transport::{Channel, Endpoint};

const OWN_URI: &str = "spiffe://magnet.local/computer-runtime";

pub struct Pki {
    root: TestCa,
    vm_issuer: TestCa,
}

impl Pki {
    pub fn new() -> Self {
        let root = TestCa::new();
        let vm_issuer = root.intermediate("vm-issuer");
        Self { root, vm_issuer }
    }

    fn config(&self, uri: &str) -> MtlsConfig {
        let issuer = if uri.starts_with(VM_SPIFFE_PREFIX) {
            &self.vm_issuer
        } else {
            &self.root
        };
        let svid = issuer.issue(uri);
        MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, self.root.ca_pem())
    }

    pub fn server(&self) -> PeerCheckedServer {
        let tls = self.config(OWN_URI);
        let peers = PeerIssuer::from_pem(&self.vm_issuer.ca_pem(), tls.cert_pem()).unwrap();
        peer_issuer::server(&tls, peers).unwrap()
    }

    pub fn channel(&self, port: u16, uri: &str) -> Channel {
        Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
            .unwrap()
            .tls_config(self.config(uri).client_tls(TEST_DNS_NAME))
            .unwrap()
            .connect_lazy()
    }
}
