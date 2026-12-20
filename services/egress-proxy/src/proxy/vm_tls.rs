use std::io;
use std::sync::Arc;
use std::time::Duration;

use service_kit::mtls::MtlsConfig;
use service_kit::mtls_stream::{peer_workload, server_config, MtlsStreamError};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_rustls::server::TlsStream;
use tokio_rustls::TlsAcceptor;

use super::vm_serve::{accept_loop, vm_conn};
use super::ProxyState;
use crate::vm::preamble::PREAMBLE_TIMEOUT;

const ALLOWED_WORKLOAD: &str = "/computer-runtime";
pub(super) const HANDSHAKE_TIMEOUT: Duration = PREAMBLE_TIMEOUT;
const TLS_HANDSHAKE_RECORD: u8 = 0x16;
const REFUSED: &str = "egress.vm_peer_refused";

pub fn vm_tls_acceptor(mtls: &MtlsConfig) -> Result<TlsAcceptor, MtlsStreamError> {
    server_config(mtls).map(TlsAcceptor::from)
}

pub async fn serve_vm_mtls(listener: TcpListener, state: Arc<ProxyState>, acceptor: TlsAcceptor) {
    accept_loop(listener, |stream| {
        tokio::spawn(admit(state.clone(), acceptor.clone(), stream));
    })
    .await;
}

async fn handshake(acceptor: TlsAcceptor, stream: TcpStream) -> io::Result<TlsStream<TcpStream>> {
    let mut first = [0u8; 1];
    stream.peek(&mut first).await?;
    if first[0] != TLS_HANDSHAKE_RECORD {
        return Err(io::ErrorKind::InvalidData.into());
    }
    acceptor.accept(stream).await
}

async fn admit(state: Arc<ProxyState>, acceptor: TlsAcceptor, stream: TcpStream) {
    let tls = match timeout(HANDSHAKE_TIMEOUT, handshake(acceptor, stream)).await {
        Ok(Ok(tls)) => tls,
        Ok(Err(_)) => return tracing::warn!(cause = "handshake_failed", "{REFUSED}"),
        Err(_) => return tracing::warn!(cause = "handshake_timeout", "{REFUSED}"),
    };
    let workload = peer_workload(tls.get_ref().1.peer_certificates());
    if workload.as_deref() != Some(ALLOWED_WORKLOAD) {
        let workload = workload.as_deref().unwrap_or("none");
        return tracing::warn!(cause = "peer_workload", workload, "{REFUSED}");
    }
    vm_conn(state, tls).await;
}
