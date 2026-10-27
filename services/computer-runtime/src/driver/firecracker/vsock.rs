//! The guest's only ways in and out: Firecracker vsock ports.
//!
//! The guest has no network interface. The runtime reaches the VM daemon by connecting to the
//! host socket of the guest's vsock device ([`super::layout::VmLayout::vsock_socket`]) and
//! asking Firecracker for a guest port with `CONNECT <port>\n`. A guest connection to the host
//! (CID 2) on port `P` makes Firecracker connect to `<vsock socket>_P`
//! ([`super::layout::VmLayout::relay_socket`]), where a [`super::relay`] forwards it to that
//! port's one fixed target. These port numbers are the contract with the VM daemon
//! (services/vm-daemon); nothing else is open.

use std::io;
use std::path::Path;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

/// Guest port of the VM daemon's gRPC server; the runtime dials it.
pub const DAEMON_PORT: u32 = 4231;
/// Host port the VM daemon dials for the runtime's gRPC (`/shared` sync RPCs).
pub const SYNC_PORT: u32 = 4241;
/// Host port the agent desktops' HTTP proxy traffic goes to (the Egress Proxy).
pub const EGRESS_PROXY_PORT: u32 = 4212;
/// Host port the VM daemon fetches and stores `/shared` bytes through (the object store).
pub const OBJECT_STORE_PORT: u32 = 4243;
/// Every guest-to-host port; each has a relay only when its target is configured.
pub const RELAY_PORTS: [u32; 3] = [SYNC_PORT, EGRESS_PROXY_PORT, OBJECT_STORE_PORT];

/// Longest `OK <host port>` reply line read, without its newline; a longer one is refused.
const MAX_REPLY: usize = 64;

/// Connects to guest port `port` through the vsock device's host socket `uds`: writes
/// `CONNECT <port>\n` and reads Firecracker's one-line `OK <host port>\n` reply. The returned
/// stream then carries the guest listener's bytes; nothing after the reply line is consumed.
/// Any other reply, or a reply line over 64 bytes, is `ConnectionRefused`; a handshake that
/// takes longer than `timeout` is `TimedOut`.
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

/// The handshake, without its time bound.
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

/// Reads one line, without its `\n`, a byte at a time so nothing after it is consumed.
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

/// A `ConnectionRefused` error naming the port.
fn refused(port: u32, why: &str) -> io::Error {
    io::Error::new(
        io::ErrorKind::ConnectionRefused,
        format!("vsock connect to port {port}: {why}"),
    )
}

#[cfg(test)]
#[path = "vsock_tests.rs"]
pub(crate) mod tests;
