use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TestSvid};
use tonic::service::Interceptor;
use tonic::{Code, Request, Status};

use super::{PeerIssuer, PEER_ISSUER_NOT_ALLOWED};
use crate::config::{Config, DriverConfig};

const VM_ISSUER_NAME: &str = "vm-issuer";
const OWN_URI: &str = "spiffe://magnet.local/computer-runtime";
const API_URI: &str = "spiffe://magnet.local/platform-api";
const VM_URI: &str = "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX";

struct Pki {
    root: TestCa,
    vm_issuer: TestCa,
}

impl Pki {
    fn new() -> Self {
        let root = TestCa::new();
        let vm_issuer = root.intermediate(VM_ISSUER_NAME);
        Self { root, vm_issuer }
    }

    fn peers(&self) -> PeerIssuer {
        PeerIssuer::from_pem(&self.vm_issuer.ca_pem(), &self.root.issue(OWN_URI).cert_pem).unwrap()
    }
}

fn ders(pem: &str) -> Vec<CertificateDer<'static>> {
    CertificateDer::pem_slice_iter(pem.as_bytes())
        .collect::<Result<_, _>>()
        .unwrap()
}

fn check(peers: &PeerIssuer, svid: &TestSvid) -> Result<(), Status> {
    peers.check(&ders(&svid.cert_pem))
}

fn assert_refused(result: Result<(), Status>, case: &str) {
    let status = result.expect_err(case);
    assert_eq!(status.code(), Code::Unauthenticated, "{case}");
    assert_eq!(status.message(), PEER_ISSUER_NOT_ALLOWED, "{case}");
}

fn firecracker(issuer_file: &std::path::Path) -> DriverConfig {
    let get = |key: &str| {
        let value = match key {
            "DATABASE_URL" => "postgres://localhost/magnet",
            "VM_DRIVER" => "firecracker",
            "FIRECRACKER_BIN" => "/usr/bin/firecracker",
            "FIRECRACKER_STATE_DIR" => "/var/lib/magnet/vms",
            "FIRECRACKER_ARCHIVE_DIR" => "/var/lib/magnet/archive",
            "FIRECRACKER_IMAGE_DIR" => "/var/lib/magnet/images",
            "FIRECRACKER_NETWORK" => "false",
            "VM_ISSUER_CA_CERT" => issuer_file.to_str()?,
            "VM_ISSUER_CA_KEY" => "/etc/issuer/ca.key",
            "COMPUTER_TLS_BUNDLE" => "/etc/tls/bundle.pem",
            _ => return None,
        };
        Some(value.to_owned())
    };
    Config::from_lookup(get).unwrap().vm_driver
}

#[test]
fn a_vm_leaf_from_the_vm_issuer_is_accepted() {
    let pki = Pki::new();
    assert!(check(&pki.peers(), &pki.vm_issuer.issue(VM_URI)).is_ok());
}

#[test]
fn a_vm_leaf_from_the_service_root_is_refused() {
    let pki = Pki::new();
    assert_refused(check(&pki.peers(), &pki.root.issue(VM_URI)), "root");
}

#[test]
fn appending_the_vm_issuer_certificate_does_not_help_a_root_signed_vm_leaf() {
    let pki = Pki::new();
    let mut svid = pki.root.issue(VM_URI);
    svid.cert_pem.push_str(&pki.vm_issuer.ca_pem());
    assert_eq!(ders(&svid.cert_pem).len(), 2);
    assert_refused(check(&pki.peers(), &svid), "appended issuer");
}

#[test]
fn a_vm_leaf_from_another_ca_with_the_issuer_name_is_refused() {
    let pki = Pki::new();
    let same_name = pki.root.intermediate(VM_ISSUER_NAME);
    assert_refused(
        check(&pki.peers(), &same_name.issue(VM_URI)),
        "same name, other key",
    );
}

#[test]
fn the_vm_issuer_vouches_for_no_other_identity() {
    let pki = Pki::new();
    let peers = pki.peers();
    for uri in [
        API_URI,
        "spiffe://magnet.local/agent-worker",
        "spiffe://magnet.local/policy-guard",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ] {
        assert_refused(check(&peers, &pki.vm_issuer.issue(uri)), uri);
    }
}

#[test]
fn a_ca_below_the_vm_issuer_vouches_for_no_other_identity() {
    let pki = Pki::new();
    let below = pki.vm_issuer.intermediate("below-vm-issuer");
    assert_refused(check(&pki.peers(), &below.issue(API_URI)), "sub-CA");
}

#[test]
fn a_vm_path_is_exactly_one_ulid() {
    let pki = Pki::new();
    let peers = pki.peers();
    for uri in [
        "spiffe://magnet.local/vm/not-a-ulid",
        "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX/x",
    ] {
        assert_refused(check(&peers, &pki.vm_issuer.issue(uri)), uri);
    }
}

#[test]
fn a_service_leaf_from_the_service_root_is_accepted() {
    let pki = Pki::new();
    assert!(check(&pki.peers(), &pki.root.issue(API_URI)).is_ok());
}

#[test]
fn without_an_issuer_services_pass_and_vms_do_not() {
    let pki = Pki::new();
    let peers = PeerIssuer::none();
    assert!(check(&peers, &pki.root.issue(API_URI)).is_ok());
    assert_refused(check(&peers, &pki.vm_issuer.issue(VM_URI)), "no issuer");
}

#[test]
fn a_request_without_a_peer_certificate_is_refused() {
    let result = PeerIssuer::none().call(Request::new(()));
    assert_refused(result.map(|_| ()), "no certificate");
}

#[test]
fn an_issuer_that_is_not_a_ca_certificate_is_a_config_error() {
    let pki = Pki::new();
    let own = pki.root.issue(OWN_URI).cert_pem;
    for bad in ["", "not a certificate", own.as_str()] {
        let err = PeerIssuer::from_pem(bad, &own).err().map(|e| e.0);
        assert_eq!(err.as_deref(), Some("VM_ISSUER_CA_CERT"), "{bad}");
    }
}

#[test]
fn an_unreadable_issuer_file_is_a_config_error() {
    let pki = Pki::new();
    let own = pki.root.issue(OWN_URI);
    let tls = MtlsConfig::from_pems(own.cert_pem, own.key_pem, pki.root.ca_pem());
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("issuer.pem");
    let missing = PeerIssuer::from_driver(&firecracker(&file), &tls);
    assert_eq!(missing.err().unwrap().0, "VM_ISSUER_CA_CERT");
    std::fs::write(&file, pki.vm_issuer.ca_pem()).unwrap();
    let peers = PeerIssuer::from_driver(&firecracker(&file), &tls).unwrap();
    assert!(check(&peers, &pki.vm_issuer.issue(VM_URI)).is_ok());
}

#[test]
fn an_issuer_that_also_issued_the_own_certificate_is_a_config_error() {
    let pki = Pki::new();
    let own = pki.vm_issuer.issue(OWN_URI).cert_pem;
    let err = PeerIssuer::from_pem(&pki.vm_issuer.ca_pem(), &own)
        .err()
        .unwrap();
    assert!(err.0.starts_with("VM_ISSUER_CA_CERT"), "{err}");
    let own = pki.root.issue(OWN_URI).cert_pem;
    assert!(PeerIssuer::from_pem(&pki.root.ca_pem(), &own).is_err());
}
