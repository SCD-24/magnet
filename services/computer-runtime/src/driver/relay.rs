//! Guest-to-host relays: for each guest-to-host port with a configured target, a listener from
//! the launcher's [`GuestTransport`] whose connections are copied both ways to that one fixed
//! `host:port`. The egress-proxy port dials over mTLS ([`super::relay_tls`]); the others dial
//! plain TCP.
//!
//! This is the launcher-independent half: it sees a guest only as a [`GuestListener`] and the
//! streams it accepts. It writes the egress attribution line itself, from the VM id and owner
//! the caller took from the host's own record of the VM, so no guest byte can stand in for it.
//!
//! The [`Relays`] of a VMM belong to the value that drives that VMM, so they go wherever it
//! goes (an operation's guard, the registry) and stop when it is dropped: the drop aborts the
//! listeners and every live connection. Dropping never removes what the transport left behind
//! (for Firecracker, the socket files): a new VMM's relays (bound after an abandoned call, or by
//! adoption) may already listen at those paths. The driver releases them with the VM's other
//! files.
//!
//! A VMM that exits on its own (a guest crash, a kill from outside the driver) keeps its
//! relays: they belong to its registry entry, which only the next operation on that VM
//! replaces, so they listen until then with no guest behind them. Nothing else connects to
//! them meanwhile: the transport restricts its listeners to the VM's own hypervisor process.

use std::sync::Arc;
use std::time::Duration;

use service_kit::pump::pump;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::task::{JoinHandle, JoinSet};

use super::layout::{validate_owner_id, validate_vm_id};
use super::relay_tls::EgressTarget;
use super::transport::{
    check_relay_port, GuestListener, GuestStream, GuestTransport, EGRESS_PROXY_PORT,
};
use super::DriverError;

/// Most connections relayed at once per VM and port; a connection over it is closed at once.
pub const MAX_CONNECTIONS: usize = 64;
/// How long connecting to a relay's target may take.
pub const TARGET_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Pause after a failed accept (such as running out of file descriptors).
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);
/// First token of the attribution line written to the egress proxy, inside mTLS, before any
/// guest byte.
const PREAMBLE_TAG: &str = "MAGNET-VM";
/// Version of the attribution line that names only the VM.
const PREAMBLE_V1: u32 = 1;
/// Version of the attribution line that also names the VM's owner.
const PREAMBLE_V2: u32 = 2;
/// Longest attribution line the egress proxy accepts, terminator included.
pub const MAX_PREAMBLE_LINE: usize = 80;
/// Terminator of the attribution line.
const PREAMBLE_END: &str = "\r\n";

/// One guest-to-host port and where its connections go.
#[derive(Debug, Clone)]
pub struct RelayRoute {
    /// The host port the guest connects to.
    pub port: u32,
    /// The one `host:port` its connections are copied to.
    pub target: String,
    /// Set on the egress-proxy port only: the connection to `target` is secured with it, then
    /// carries the attribution line before any guest byte.
    pub egress: Option<EgressTarget>,
}

impl RelayRoute {
    /// A route to `target`; the egress-proxy port gets `egress` and no other port does.
    #[must_use]
    pub fn new(port: u32, target: &str, egress: Option<&EgressTarget>) -> Self {
        Self {
            port,
            target: target.to_string(),
            egress: egress.filter(|_| port == EGRESS_PROXY_PORT).cloned(),
        }
    }
}

/// The running relays of one VMM; aborted, with their live connections, when dropped.
#[derive(Debug, Default)]
pub struct Relays {
    tasks: Vec<JoinHandle<()>>,
}

impl Relays {
    /// How many ports are relayed.
    #[must_use]
    pub fn len(&self) -> usize {
        self.tasks.len()
    }

    /// Whether no port is relayed.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.tasks.is_empty()
    }
}

impl Drop for Relays {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

/// Binds one relay per route for VM `vm_id` on `transport`, each replacing whatever listener
/// the transport had for that VM and port. `owner` is the VM's owner from the host's record;
/// with it the egress attribution line is version 2. Must run inside a tokio runtime. On `Err`
/// the relays already bound stop; what the transport left for them is the caller's cleanup.
/// Boot, restore and adoption all come through here, so the egress relay dials over mTLS on
/// each of them.
///
/// `bind` does not trust its arguments: the `vm_id` and the `owner` end up in the line the
/// Egress Proxy takes as the truth about who connected, so both are checked here
/// ([`validate_vm_id`], [`check_owner`]) and each route's port must be one of
/// [`super::transport::RELAY_PORTS`], each once. All of that is checked before the first listener is
/// created, so a refusal binds nothing.
///
/// # Errors
/// A `vm_id` or `owner` that is not valid, a port outside the relay ports, or a listener the
/// transport could not start.
pub fn bind<T: GuestTransport>(
    transport: &T,
    vm_id: &str,
    owner: Option<&str>,
    routes: Vec<RelayRoute>,
) -> Result<Relays, DriverError> {
    validate_vm_id(vm_id)?;
    if let Some(owner) = owner {
        check_owner(vm_id, owner).map_err(DriverError::new)?;
    }
    for (i, route) in routes.iter().enumerate() {
        check_relay_port(route.port)?;
        if routes[..i].iter().any(|earlier| earlier.port == route.port) {
            return Err(DriverError::new(format!(
                "port {} is routed twice: one listener per port",
                route.port
            )));
        }
    }
    let mut relays = Relays::default();
    for route in routes {
        let listener = transport.listen(vm_id, route.port)?;
        let owner = (route.port == EGRESS_PROXY_PORT)
            .then(|| owner.map(str::to_string))
            .flatten();
        let relay = Arc::new(Relay {
            vm_id: vm_id.to_string(),
            port: route.port,
            target: route.target,
            egress: route.egress,
            owner,
        });
        relays.tasks.push(tokio::spawn(relay.serve(listener)));
    }
    Ok(relays)
}

/// Whether `owner` may go on the version 2 attribution line of VM `vm_id`: a valid owner id
/// ([`validate_owner_id`]: non-empty, ASCII letters and digits only, so no space, CR, LF or NUL
/// can end or extend the line) that keeps the line within [`MAX_PREAMBLE_LINE`]; the reason
/// when not. [`bind`] applies it to every owner it is given.
pub fn check_owner(vm_id: &str, owner: &str) -> Result<(), String> {
    validate_owner_id(owner).map_err(|e| e.message().to_string())?;
    let line = preamble(PREAMBLE_V2, vm_id, Some(owner));
    if line.len() > MAX_PREAMBLE_LINE {
        return Err(format!("owner id makes the preamble {} bytes", line.len()));
    }
    Ok(())
}

/// `MAGNET-VM <version> <vm_id>[ <owner>]\r\n`.
pub(crate) fn preamble(version: u32, vm_id: &str, owner: Option<&str>) -> String {
    let owner = owner.map_or_default(|o| format!(" {o}"));
    format!("{PREAMBLE_TAG} {version} {vm_id}{owner}{PREAMBLE_END}")
}

/// The version 2 line's constant, for tests that size the longest owner.
#[cfg(test)]
pub(crate) const V2: u32 = PREAMBLE_V2;

/// One port's relay, shared by its listener and its connections.
struct Relay {
    vm_id: String,
    port: u32,
    target: String,
    /// Set on the egress-proxy port only: the connection is secured with it, then carries
    /// [`Relay::preamble_line`] before any guest byte. The proxy trusts that line because the
    /// connection authenticates this service.
    egress: Option<EgressTarget>,
    /// The VM's owner when known: the preamble is then version 2.
    owner: Option<String>,
}

impl Relay {
    /// Accepts until aborted. Each connection runs in a task of `live`, which goes with this
    /// task: aborting it aborts them all.
    async fn serve<L: GuestListener>(self: Arc<Self>, mut listener: L) {
        let mut live = JoinSet::new();
        loop {
            match listener.accept().await {
                Ok(guest) => self.admit(&mut live, guest),
                Err(e) => {
                    tracing::warn!(
                        vm_id = %self.vm_id,
                        port = self.port,
                        error = %e,
                        "relay accept failed"
                    );
                    tokio::time::sleep(ACCEPT_BACKOFF).await;
                }
            }
        }
    }

    /// Relays `guest` in a task of `live`, or closes it when the port is at its cap (finished
    /// connections are reaped first, so the cap counts live ones).
    fn admit<S: GuestStream>(self: &Arc<Self>, live: &mut JoinSet<()>, guest: S) {
        while live.try_join_next().is_some() {}
        if live.len() >= MAX_CONNECTIONS {
            tracing::warn!(
                vm_id = %self.vm_id,
                port = self.port,
                max = MAX_CONNECTIONS,
                "relay at its connection cap; closing a new connection"
            );
            drop(guest);
            return;
        }
        live.spawn(Arc::clone(self).forward(guest));
    }

    /// The line naming this relay's VM: `MAGNET-VM 2 <vm_id> <user_id>\r\n` when its owner
    /// is known, else `MAGNET-VM 1 <vm_id>\r\n`.
    fn preamble_line(&self) -> String {
        match &self.owner {
            Some(owner) => preamble(PREAMBLE_V2, &self.vm_id, Some(owner)),
            None => preamble(PREAMBLE_V1, &self.vm_id, None),
        }
    }

    /// Connects to the target (bounded by [`TARGET_CONNECT_TIMEOUT`]); `None`, after logging,
    /// when it cannot be reached.
    async fn connect(&self) -> Option<TcpStream> {
        let connect = TcpStream::connect(self.target.as_str());
        match tokio::time::timeout(TARGET_CONNECT_TIMEOUT, connect).await {
            Ok(Ok(host)) => Some(host),
            Ok(Err(e)) => {
                tracing::warn!(
                    vm_id = %self.vm_id,
                    port = self.port,
                    target = %self.target,
                    error = %e,
                    "relay target refused"
                );
                None
            }
            Err(_) => {
                tracing::warn!(
                    vm_id = %self.vm_id,
                    port = self.port,
                    target = %self.target,
                    "relay target connect timed out"
                );
                None
            }
        }
    }

    /// Connects to the target, secures the connection and writes the preamble when this relay
    /// is the egress proxy's, then copies; a target that cannot be reached or fails its checks
    /// closes `guest`, with no preamble written.
    async fn forward<S: GuestStream>(self: Arc<Self>, guest: S) {
        let Some(tcp) = self.connect().await else {
            return;
        };
        let Some(egress) = &self.egress else {
            return self.copy(guest, tcp).await;
        };
        match egress.secure(tcp).await {
            Ok(mut tls) => {
                if self.write_preamble(&mut tls).await {
                    self.copy(guest, tls).await;
                }
            }
            Err(reason) => tracing::warn!(
                vm_id = %self.vm_id,
                port = self.port,
                target = %self.target,
                reason,
                "relay target refused over mTLS"
            ),
        }
    }

    /// Writes the attribution line; `false`, after logging, when that fails.
    async fn write_preamble(&self, host: &mut (impl AsyncWrite + Unpin)) -> bool {
        let written = host.write_all(self.preamble_line().as_bytes()).await;
        if let Err(e) = &written {
            tracing::debug!(
                vm_id = %self.vm_id,
                port = self.port,
                error = %e,
                "relay preamble write failed"
            );
        }
        written.is_ok()
    }

    /// Copies both ways until the first EOF or error on either side and closes both.
    async fn copy(
        &self,
        guest: impl AsyncRead + AsyncWrite + Unpin,
        host: impl AsyncRead + AsyncWrite + Unpin,
    ) {
        let end = pump(guest, host, None).await;
        tracing::debug!(
            vm_id = %self.vm_id,
            port = self.port,
            up = end.up,
            down = end.down,
            cause = ?end.cause,
            "relay connection ended"
        );
    }
}
