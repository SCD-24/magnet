use std::sync::Arc;

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use service_kit::ca_cert::is_ca;
use service_kit::mtls::{is_ulid, single_uri_san, MtlsConfig, SpiffeId};
use tonic::service::{Interceptor, InterceptorLayer};
use tonic::transport::Server;
use tonic::{Request, Status};
use tower::layer::util::{Identity, Stack};
use x509_parser::certificate::X509Certificate;

use crate::config::{ConfigError, DriverConfig, VM_WORKLOAD_PREFIX};

pub const PEER_ISSUER_NOT_ALLOWED: &str = "peer_issuer_not_allowed";
const ISSUER_CERT_KEY: &str = "VM_ISSUER_CA_CERT";
const OWN_CERT_KEY: &str = "COMPUTER_TLS_CERT";

pub type PeerCheckedServer = Server<Stack<InterceptorLayer<PeerIssuer>, Identity>>;

struct VmIssuer {
    cert: CertificateDer<'static>,
    name: Vec<u8>,
}

#[derive(Clone)]
pub struct PeerIssuer {
    vm: Option<Arc<VmIssuer>>,
}

impl PeerIssuer {
    #[must_use]
    pub fn none() -> Self {
        Self { vm: None }
    }

    pub fn from_pem(issuer_pem: &str, own_cert_pem: &str) -> Result<Self, ConfigError> {
        let issuer = VmIssuer::from_pem(issuer_pem).ok_or_else(|| invalid(ISSUER_CERT_KEY))?;
        let own = CertificateDer::pem_slice_iter(own_cert_pem.as_bytes())
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| invalid(OWN_CERT_KEY))?;
        if own.is_empty() || own.iter().any(|cert| parse(cert).is_none()) {
            return Err(invalid(OWN_CERT_KEY));
        }
        if issuer.touches(&own) {
            return Err(ConfigError(format!(
                "{ISSUER_CERT_KEY}: it also issued {OWN_CERT_KEY}"
            )));
        }
        Ok(Self {
            vm: Some(Arc::new(issuer)),
        })
    }

    pub fn from_driver(driver: &DriverConfig, tls: &MtlsConfig) -> Result<Self, ConfigError> {
        let DriverConfig::Firecracker(fc) = driver else {
            return Ok(Self::none());
        };
        let issuer_pem =
            std::fs::read_to_string(&fc.issuer.cert).map_err(|_| invalid(ISSUER_CERT_KEY))?;
        Self::from_pem(&issuer_pem, tls.cert_pem())
    }

    pub fn check(&self, certs: &[CertificateDer<'_>]) -> Result<(), Status> {
        let Some((leaf, peer)) = identity(certs) else {
            return Err(refused("unknown", "no valid peer identity"));
        };
        let path = peer.workload();
        self.verdict(path, leaf, certs)
            .map_err(|reason| refused(path, reason))
    }

    fn verdict(
        &self,
        path: &str,
        leaf: &CertificateDer<'_>,
        certs: &[CertificateDer<'_>],
    ) -> Result<(), &'static str> {
        match (path.strip_prefix(VM_WORKLOAD_PREFIX), &self.vm) {
            (Some(_), None) => Err("no VM issuer is configured"),
            (Some(id), Some(_)) if !is_ulid(id) => Err("not a VM path"),
            (Some(_), Some(vm)) if !vm.signed(leaf) => Err("not signed by the VM issuer"),
            (None, Some(vm)) if vm.touches(certs) => Err("the chain names the VM issuer"),
            _ => Ok(()),
        }
    }
}

impl Interceptor for PeerIssuer {
    fn call(&mut self, request: Request<()>) -> Result<Request<()>, Status> {
        let certs = request.peer_certs().unwrap_or_default();
        self.check(&certs)?;
        Ok(request)
    }
}

impl VmIssuer {
    fn from_pem(pem: &str) -> Option<Self> {
        let cert = CertificateDer::from_pem_slice(pem.as_bytes()).ok()?;
        if !is_ca(&cert).ok()? {
            return None;
        }
        let name = parse(&cert)?.subject().as_raw().to_vec();
        Some(Self { cert, name })
    }

    fn signed(&self, leaf: &CertificateDer<'_>) -> bool {
        let (Some(issuer), Some(leaf)) = (parse(&self.cert), parse(leaf)) else {
            return false;
        };
        leaf.issuer().as_raw() == self.name
            && leaf.verify_signature(Some(issuer.public_key())).is_ok()
    }

    fn touches(&self, certs: &[CertificateDer<'_>]) -> bool {
        certs.iter().any(|der| {
            parse(der).is_none_or(|cert| {
                cert.subject().as_raw() == self.name || cert.issuer().as_raw() == self.name
            })
        })
    }
}

pub fn server(
    tls: &MtlsConfig,
    peers: PeerIssuer,
) -> Result<PeerCheckedServer, tonic::transport::Error> {
    Ok(Server::builder()
        .tls_config(tls.server_tls())?
        .layer(InterceptorLayer::new(peers)))
}

fn parse<'a>(der: &'a CertificateDer<'_>) -> Option<X509Certificate<'a>> {
    let (_, cert) = x509_parser::parse_x509_certificate(der.as_ref()).ok()?;
    Some(cert)
}

fn identity<'a, 'b>(certs: &'a [CertificateDer<'b>]) -> Option<(&'a CertificateDer<'b>, SpiffeId)> {
    let leaf = certs.first()?;
    let uri = single_uri_san(leaf.as_ref()).ok()?;
    Some((leaf, SpiffeId::parse(&uri).ok()?))
}

fn invalid(key: &str) -> ConfigError {
    ConfigError(key.to_owned())
}

fn refused(workload: &str, reason: &str) -> Status {
    tracing::warn!(workload, reason, "peer refused");
    Status::unauthenticated(PEER_ISSUER_NOT_ALLOWED)
}

#[cfg(test)]
#[path = "peer_issuer_tests.rs"]
mod tests;
