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

pub const MAX_CONNECTIONS: usize = 64;
pub const TARGET_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);
const PREAMBLE_TAG: &str = "MAGNET-VM";
const PREAMBLE_V1: u32 = 1;
const PREAMBLE_V2: u32 = 2;
pub const MAX_PREAMBLE_LINE: usize = 80;
const PREAMBLE_END: &str = "\r\n";

#[derive(Debug, Clone)]
pub struct RelayRoute {
    pub port: u32,
    pub target: String,
    pub egress: Option<EgressTarget>,
}

impl RelayRoute {
    #[must_use]
    pub fn new(port: u32, target: &str, egress: Option<&EgressTarget>) -> Self {
        Self {
            port,
            target: target.to_string(),
            egress: egress.filter(|_| port == EGRESS_PROXY_PORT).cloned(),
        }
    }
}

#[derive(Debug, Default)]
pub struct Relays {
    tasks: Vec<JoinHandle<()>>,
}

impl Relays {
    #[must_use]
    pub fn len(&self) -> usize {
        self.tasks.len()
    }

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

pub fn check_owner(vm_id: &str, owner: &str) -> Result<(), String> {
    validate_owner_id(owner).map_err(|e| e.message().to_string())?;
    let line = preamble(PREAMBLE_V2, vm_id, Some(owner));
    if line.len() > MAX_PREAMBLE_LINE {
        return Err(format!("owner id makes the preamble {} bytes", line.len()));
    }
    Ok(())
}

pub(crate) fn preamble(version: u32, vm_id: &str, owner: Option<&str>) -> String {
    let owner = owner.map_or_default(|o| format!(" {o}"));
    format!("{PREAMBLE_TAG} {version} {vm_id}{owner}{PREAMBLE_END}")
}

#[cfg(test)]
pub(crate) const V2: u32 = PREAMBLE_V2;

struct Relay {
    vm_id: String,
    port: u32,
    target: String,
    egress: Option<EgressTarget>,
    owner: Option<String>,
}

impl Relay {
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

    fn preamble_line(&self) -> String {
        match &self.owner {
            Some(owner) => preamble(PREAMBLE_V2, &self.vm_id, Some(owner)),
            None => preamble(PREAMBLE_V1, &self.vm_id, None),
        }
    }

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
