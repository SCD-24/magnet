//! Startup of transparent egress, behind `VM_DAEMON_TRANSPARENT` and over vsock only: binds the
//! fake DNS on `127.0.0.1:53` (UDP and TCP) and the transparent listener on `127.0.0.1:3129`,
//! then applies the guest route and rules ([`netsetup::apply`]). It fails open: a bind or setup
//! failure is logged, the listeners are stopped, and the daemon goes on as without the switch.
//! The rules are only applied once both listeners are bound, so the pool is never redirected
//! to nothing.

use std::future::Future;
use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};

use tokio::net::{TcpListener, UdpSocket};
use tokio::sync::oneshot;
use tokio::task::AbortHandle;

use crate::fakedns::{self, FakeDns};
use crate::host::Host;
use crate::netsetup;
use crate::transparent::{self, TRANSPARENT_ADDR};
use crate::transport::Transport;

/// Environment variable switching transparent egress on (`1`/`true`) or off (`0`/`false`).
pub const TRANSPARENT_ENV: &str = "VM_DAEMON_TRANSPARENT";
/// Where the fake DNS listens (UDP and TCP): `127.0.0.1:53`.
pub const DNS_ADDR: SocketAddr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 53));

/// The switch's value: `Some(on)` for `1`/`true`/`0`/`false`, `None` for anything else.
#[must_use]
pub fn parse_switch(value: &str) -> Option<bool> {
    match value {
        "1" | "true" => Some(true),
        "0" | "false" => Some(false),
        _ => None,
    }
}

/// Whether transparent egress starts: the switch is on and the transport is vsock. An unset
/// switch is off; an invalid one is off with a warning.
#[must_use]
pub fn wanted(value: Option<&str>, transport: Transport) -> bool {
    let on = value.is_some_and(|v| {
        parse_switch(v).unwrap_or_else(|| {
            tracing::warn!(
                value = v,
                "invalid {TRANSPARENT_ENV}: transparent egress off"
            );
            false
        })
    });
    on && transport == Transport::Vsock
}

/// The running fake DNS and transparent listener; dropping this leaves both running.
pub struct Listeners {
    dns: AbortHandle,
    stop: oneshot::Sender<()>,
}

impl Listeners {
    /// Stops both: the fake DNS at once, the transparent listener on its next accept.
    pub fn stop(self) {
        self.dns.abort();
        let _ = self.stop.send(());
    }
}

/// Binds the fake DNS on `dns_addr` (UDP and TCP) and the transparent listener on
/// `transparent_addr`, sharing one [`FakeDns`], and serves both; the transparent listener
/// until `shutdown` resolves or [`Listeners::stop`].
///
/// # Errors
/// When an address cannot be bound, naming it; nothing is left bound or running.
pub async fn start_transparent_egress(
    dns_addr: SocketAddr,
    transparent_addr: SocketAddr,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> io::Result<Listeners> {
    let named = |e: io::Error| io::Error::new(e.kind(), format!("cannot bind {dns_addr}: {e}"));
    let udp = UdpSocket::bind(dns_addr).await.map_err(named)?;
    let tcp = TcpListener::bind(dns_addr).await.map_err(named)?;
    let map = FakeDns::default();
    let (stop, stopped) = oneshot::channel::<()>();
    let until = async move {
        tokio::select! {
            Ok(()) = stopped => {}
            () = shutdown => {}
        }
    };
    transparent::start_transparent(transparent_addr, map.clone(), until).await?;
    let dns = tokio::spawn(fakedns::serve(map, udp, tcp)).abort_handle();
    Ok(Listeners { dns, stop })
}

/// Starts transparent egress on [`DNS_ADDR`] and [`TRANSPARENT_ADDR`] and applies the guest
/// rules through `host`. Never fails: any failure is logged and leaves nothing listening.
pub async fn start(host: &dyn Host, shutdown: impl Future<Output = ()> + Send + 'static) {
    let listeners = match start_transparent_egress(DNS_ADDR, TRANSPARENT_ADDR, shutdown).await {
        Ok(listeners) => listeners,
        Err(e) => {
            tracing::error!(error = %e, "transparent egress not started: rules not applied");
            return;
        }
    };
    match netsetup::apply(host).await {
        Ok(()) => tracing::info!("transparent egress started"),
        Err(e) => {
            tracing::error!(error = %e, "transparent egress setup failed: listeners stopped");
            listeners.stop();
        }
    }
}
