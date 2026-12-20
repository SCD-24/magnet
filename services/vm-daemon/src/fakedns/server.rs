use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinSet;

use super::{answer, FakeDns};

pub const MAX_UDP: usize = 512;
pub const MAX_TCP: usize = 1024;
pub const MAX_TCP_CONNECTIONS: usize = 16;
pub const TCP_IDLE: Duration = Duration::from_secs(5);
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

pub async fn serve(map: FakeDns, udp: UdpSocket, tcp: TcpListener) {
    tokio::join!(serve_udp(map.clone(), udp), serve_tcp(map, tcp));
}

async fn serve_udp(map: FakeDns, udp: UdpSocket) {
    let mut buf = [0u8; MAX_UDP + 1];
    loop {
        match udp.recv_from(&mut buf).await {
            Ok((n, peer)) => reply_udp(&map, &udp, &buf[..n], peer).await,
            Err(e) => {
                tracing::warn!(error = %e, "fake dns udp receive failed");
                tokio::time::sleep(ACCEPT_BACKOFF).await;
            }
        }
    }
}

async fn reply_udp(map: &FakeDns, udp: &UdpSocket, packet: &[u8], peer: SocketAddr) {
    if packet.len() > MAX_UDP {
        tracing::debug!("oversized dns datagram dropped");
        return;
    }
    let Some(reply) = answer(map, packet) else {
        return;
    };
    if let Err(e) = udp.send_to(&reply, peer).await {
        tracing::debug!(error = %e, "fake dns udp reply failed");
    }
}

async fn serve_tcp(map: FakeDns, tcp: TcpListener) {
    let permits = Arc::new(Semaphore::new(MAX_TCP_CONNECTIONS));
    let mut conns = JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = conns.join_next(), if !conns.is_empty() => {}
            accepted = tcp.accept() => match accepted {
                Ok((stream, _)) => admit(&map, stream, &permits, &mut conns),
                Err(e) => {
                    tracing::warn!(error = %e, "fake dns tcp accept failed");
                    tokio::time::sleep(ACCEPT_BACKOFF).await;
                }
            },
        }
    }
}

fn admit(map: &FakeDns, stream: TcpStream, permits: &Arc<Semaphore>, conns: &mut JoinSet<()>) {
    if let Ok(permit) = permits.clone().try_acquire_owned() {
        conns.spawn(serve_conn(map.clone(), stream, permit));
    } else {
        tracing::warn!(
            max = MAX_TCP_CONNECTIONS,
            "fake dns tcp at its cap: connection closed"
        );
    }
}

async fn serve_conn(map: FakeDns, mut stream: TcpStream, _permit: OwnedSemaphorePermit) {
    let mut buf = [0u8; MAX_TCP];
    while let Ok(Some(n)) = tokio::time::timeout(TCP_IDLE, read_frame(&mut stream, &mut buf)).await
    {
        let Some(reply) = answer(&map, &buf[..n]) else {
            return;
        };
        let Ok(len) = u16::try_from(reply.len()) else {
            return;
        };
        let framed = [&len.to_be_bytes()[..], &reply].concat();
        if stream.write_all(&framed).await.is_err() {
            return;
        }
    }
}

async fn read_frame(stream: &mut TcpStream, buf: &mut [u8; MAX_TCP]) -> Option<usize> {
    let len = usize::from(stream.read_u16().await.ok()?);
    if len == 0 || len > MAX_TCP {
        tracing::debug!(len, "bad dns tcp frame length: connection closed");
        return None;
    }
    stream.read_exact(&mut buf[..len]).await.ok()?;
    Some(len)
}

#[cfg(test)]
#[path = "server_tests.rs"]
mod tests;
