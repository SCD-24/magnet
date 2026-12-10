//! The host side of the guest link: how the runtime reaches a VM's daemon and how a guest
//! reaches the host. Launcher-independent; each launcher supplies one [`GuestTransport`] (the
//! Firecracker one is [`super::firecracker::transport::FirecrackerTransport`]).
//!
//! A guest has no network interface: these two directions are its only ways in and out.
//!
//! - **Host to guest** ([`GuestTransport::connect`]): the runtime opens a stream to a port the
//!   guest listens on (the VM daemon, [`DAEMON_PORT`]).
//! - **Guest to host** ([`GuestTransport::listen`]): a guest connection to host port `P` arrives
//!   on the [`GuestListener`] for that VM and port, where [`super::relay`] forwards it to that
//!   port's one fixed target.
//!
//! The rules every implementation keeps (the relay and the dialer rely on them, and
//! `transport_contract.rs` tests the ones a test can see):
//!
//! 1. **One listener per VM and port, never shared, never wildcard.** `listen` names one VM id
//!    and one port; a connection a listener accepts came from that VM's guest on that port and
//!    from nowhere else. A second `listen` for the same VM and port replaces the first: from then
//!    on only the second receives connections.
//! 2. **Restricted before reachable.** A listener is set up (restricted to the VM's own
//!    hypervisor process) before anything can connect to it. What "restricted" means is the
//!    transport's: for Firecracker, mode 0600 and the jailer's uid.
//! 3. **Listeners die with the VM.** Dropping a [`GuestListener`] ends it: nothing accepts
//!    afterwards. Whatever the host left behind (a socket file) never leads to another VM.
//! 4. **The stamp is the host's.** A transport hands over bytes and nothing else: it never
//!    learns or reports who the guest says it is. The VM a connection belongs to is the one
//!    named in `listen`, which the caller took from the host's own record of the VM.
//! 5. **VM ids are never reused** (the caller's rule: ids are fresh ULIDs). Rules 1 and 3 keep
//!    a stale endpoint of an old VM from reaching a new one only because of this.

use std::io;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncRead, AsyncWrite};

use super::DriverError;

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

/// Accepts `port` only if it is one of [`RELAY_PORTS`]: the one guest-to-host ports the host
/// ever listens on. Every [`GuestTransport::listen`] calls this first, and so does
/// [`super::relay::bind`], so a caller (a future launcher) cannot open a listener on any other
/// port, such as the daemon's own.
///
/// # Errors
/// A port outside [`RELAY_PORTS`].
pub fn check_relay_port(port: u32) -> Result<(), DriverError> {
    if RELAY_PORTS.contains(&port) {
        Ok(())
    } else {
        Err(DriverError::new(format!("port {port} is not a relay port")))
    }
}

/// A byte stream to or from a guest.
pub trait GuestStream: AsyncRead + AsyncWrite + Unpin + Send + 'static {}

impl<T: AsyncRead + AsyncWrite + Unpin + Send + 'static> GuestStream for T {}

/// The host side of the link to the guests of one launcher. See the module docs for the rules.
#[async_trait]
pub trait GuestTransport: Send + Sync + 'static {
    /// A connection to or from a guest.
    type Stream: GuestStream;
    /// The accepting end of one VM's guest-to-host port.
    type Listener: GuestListener<Stream = Self::Stream>;

    /// Checks, before the first [`GuestTransport::connect`] of a dial, that what the host keeps
    /// for `vm_id` is what the launcher put there (for Firecracker: a socket, not a symlink).
    /// An `Err` refuses the dial. The default accepts.
    fn preflight(&self, _vm_id: &str) -> Result<(), DriverError> {
        Ok(())
    }

    /// Opens a stream to guest port `port` of VM `vm_id`. The stream carries the guest
    /// listener's bytes and nothing the transport itself wrote. A port nobody listens on, or a
    /// VM that is not running, is an `Err`; a guest that does not answer within `timeout` is
    /// [`io::ErrorKind::TimedOut`].
    async fn connect(&self, vm_id: &str, port: u32, timeout: Duration) -> io::Result<Self::Stream>;

    /// Starts the listener for connections the guest of `vm_id` makes to host port `port`,
    /// replacing any earlier one for that VM and port. Must run inside a tokio runtime. A port
    /// outside [`RELAY_PORTS`] is an `Err` ([`check_relay_port`], to be called before anything
    /// is created); so is a `vm_id` that is not a valid VM id.
    fn listen(&self, vm_id: &str, port: u32) -> Result<Self::Listener, DriverError>;
}

/// The accepting end of one VM's guest-to-host port. Dropping it ends the listener.
#[async_trait]
pub trait GuestListener: Send + 'static {
    /// What an accepted connection is.
    type Stream: GuestStream;

    /// Waits for the next guest connection.
    async fn accept(&mut self) -> io::Result<Self::Stream>;
}

#[cfg(test)]
#[path = "transport_contract.rs"]
pub(crate) mod contract;

#[cfg(test)]
#[path = "transport_fake_tests.rs"]
mod fake_tests;
