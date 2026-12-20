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

pub const TRANSPARENT_ENV: &str = "VM_DAEMON_TRANSPARENT";
pub const DNS_ADDR: SocketAddr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 53));

#[must_use]
pub fn parse_switch(value: &str) -> Option<bool> {
    match value {
        "1" | "true" => Some(true),
        "0" | "false" => Some(false),
        _ => None,
    }
}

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

pub struct Listeners {
    dns: AbortHandle,
    stop: oneshot::Sender<()>,
}

impl Listeners {
    pub fn stop(self) {
        self.dns.abort();
        let _ = self.stop.send(());
    }
}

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
