use std::io;
use std::path::Path;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

pub use crate::driver::transport::{
    DAEMON_PORT, EGRESS_PROXY_PORT, OBJECT_STORE_PORT, RELAY_PORTS, SYNC_PORT,
};

const MAX_REPLY: usize = 64;

pub async fn connect(uds: &Path, port: u32, timeout: Duration) -> io::Result<UnixStream> {
    tokio::time::timeout(timeout, handshake(uds, port))
        .await
        .map_err(|_| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                format!("vsock connect to port {port} timed out after {timeout:?}"),
            )
        })?
}

async fn handshake(uds: &Path, port: u32) -> io::Result<UnixStream> {
    let mut stream = UnixStream::connect(uds).await?;
    stream
        .write_all(format!("CONNECT {port}\n").as_bytes())
        .await?;
    let reply = read_line(&mut stream, port).await?;
    let ok = reply
        .strip_prefix("OK ")
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
    if ok {
        Ok(stream)
    } else {
        Err(refused(port, &format!("unexpected reply {reply:?}")))
    }
}

async fn read_line(stream: &mut UnixStream, port: u32) -> io::Result<String> {
    let mut line = Vec::new();
    loop {
        let byte = stream.read_u8().await?;
        if byte == b'\n' {
            return String::from_utf8(line).map_err(|_| refused(port, "reply is not UTF-8"));
        }
        if line.len() >= MAX_REPLY {
            return Err(refused(port, "reply too long"));
        }
        line.push(byte);
    }
}

fn refused(port: u32, why: &str) -> io::Error {
    io::Error::new(
        io::ErrorKind::ConnectionRefused,
        format!("vsock connect to port {port}: {why}"),
    )
}

#[cfg(test)]
#[path = "vsock_tests.rs"]
pub(crate) mod tests;
