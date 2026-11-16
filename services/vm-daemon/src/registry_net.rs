//! The per-agent network namespace for registry installs and the relay that listens inside it.
//!
//! A registries unit runs in the namespace `magnet-reg-<agent>`, which holds nothing but
//! loopback and one listener on `127.0.0.1:3128`. The daemon binds that listener from inside
//! the namespace and relays its connections to the Egress Proxy on host vsock port 4212, each
//! headed by a fixed line that names the agent and marks the connection as credential-free.
//! The guest has no packet filter, so the namespace is the only isolation.

use std::collections::HashMap;
use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::path::Path;
use std::sync::{Arc, Mutex as StdMutex};

use async_trait::async_trait;
use tokio::sync::Mutex;

use crate::error::DesktopError;
use crate::host::{Cmd, Host, HostError};
use crate::relay::{self, Head, RelayTarget, TcpEnds, MAX_CONNECTIONS};
use crate::shared::run_ok;
use crate::transport::EGRESS_PROXY_ADDR;
use crate::vsock::{self, VsockDial};

/// Where `ip netns` keeps the named network namespaces.
const NETNS_DIR: &str = "/run/netns";
/// Prefix of an agent's registries namespace; the agent's lowercase id follows.
const NETNS_PREFIX: &str = "magnet-reg-";
/// Name of the relay in the logs.
const RELAY_NAME: &str = "registries";

/// Binds the relay's listener inside the namespace at the given path.
pub(crate) type Bind = fn(&Path) -> io::Result<std::net::TcpListener>;

/// Name of the registries namespace of the agent `id` (lowercase).
pub(crate) fn netns_name(id: &str) -> String {
    format!("{NETNS_PREFIX}{id}")
}

/// Path of the registries namespace of the agent `id` (lowercase).
pub(crate) fn netns_path(id: &str) -> String {
    format!("{NETNS_DIR}/{}", netns_name(id))
}

/// The line that heads every connection relayed for the agent `id`: its ULID in upper case and
/// the mark that the connection carries no credentials.
pub(crate) fn head_line(id: &str) -> Vec<u8> {
    format!("MAGNET-AGENT {} nocred\r\n", id.to_ascii_uppercase()).into_bytes()
}

/// The head of a registries relay: always the same line, whoever connected.
struct FixedHead(Vec<u8>);

#[async_trait]
impl Head for FixedHead {
    async fn head(&self, _ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        Some(self.0.clone())
    }
}

/// Creates the namespace `name` with its loopback interface up.
async fn create(host: &dyn Host, name: &str) -> Result<(), DesktopError> {
    run_ok(host, &Cmd::new("ip", ["netns", "add", name])).await?;
    run_ok(
        host,
        &Cmd::new("ip", ["-n", name, "link", "set", "lo", "up"]),
    )
    .await
}

/// Deletes the namespace `name`.
async fn delete(host: &dyn Host, name: &str) -> Result<(), DesktopError> {
    run_ok(host, &Cmd::new("ip", ["netns", "delete", name])).await
}

/// Binds `127.0.0.1:3128` inside the namespace at `netns`, on an OS thread of its own: the
/// thread's namespace is changed for good, so it ends once the listener is bound.
pub(crate) fn bind_in_netns(netns: &Path) -> io::Result<std::net::TcpListener> {
    let netns = netns.to_path_buf();
    let thread = std::thread::Builder::new()
        .name("registries-bind".into())
        .spawn(move || bind_here(&netns))?;
    thread
        .join()
        .map_err(|_| io::Error::other("the registries bind thread panicked"))?
}

/// Moves the calling thread into the namespace at `netns` and binds the listener there.
fn bind_here(netns: &Path) -> io::Result<std::net::TcpListener> {
    let file = File::open(netns)?;
    // SAFETY: the fd is the open namespace file `file` owns for the whole call; `setns` only
    // changes the network namespace of the calling thread, which ends after the bind.
    let rc = unsafe { libc::setns(file.as_raw_fd(), libc::CLONE_NEWNET) };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    let listener = std::net::TcpListener::bind(EGRESS_PROXY_ADDR)?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

/// Starts the relay of the agent `id` on `listener`, to host vsock port 4212. It runs for the
/// rest of the daemon's life.
fn serve(id: &str, listener: std::net::TcpListener) -> io::Result<()> {
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let target = RelayTarget {
        name: RELAY_NAME,
        dial: Arc::new(VsockDial::new(vsock::EGRESS_PORT)),
        head: Arc::new(FixedHead(head_line(id))),
    };
    tokio::spawn(relay::serve_with_head(
        target,
        listener,
        MAX_CONNECTIONS,
        std::future::pending(),
    ));
    Ok(())
}

/// A failed bind or relay start of the namespace at `path`, as a host error.
fn relay_error(path: &str, e: &io::Error) -> DesktopError {
    DesktopError::Host(HostError(format!(
        "cannot start the registries relay in {path}: {e}"
    )))
}

/// Which agents' registries namespaces this daemon process has set up.
#[derive(Debug)]
pub(crate) struct Namespaces {
    /// Binds the relay's listener inside a namespace.
    bind: Bind,
    /// Per agent (lowercase id): whether its namespace and relay are set up. The lock of an
    /// agent serialises its set-up.
    agents: StdMutex<HashMap<String, Arc<Mutex<bool>>>>,
}

impl Default for Namespaces {
    fn default() -> Self {
        Self::with_bind(bind_in_netns)
    }
}

impl Namespaces {
    /// The state with `bind` binding the listeners.
    pub(crate) fn with_bind(bind: Bind) -> Self {
        Self {
            bind,
            agents: StdMutex::new(HashMap::new()),
        }
    }

    /// Makes sure the namespace of the agent `id` (lowercase) and its relay exist, and returns
    /// the namespace path. The first call per agent sets them up; later ones return at once. A
    /// failed step leaves the agent not set up, so the next call tries again.
    ///
    /// # Panics
    /// Only if the agents mutex is poisoned.
    pub(crate) async fn ensure(&self, host: &dyn Host, id: &str) -> Result<String, DesktopError> {
        let path = netns_path(id);
        let agent = self.agent(id);
        let mut ready = agent.lock().await;
        if !*ready {
            self.set_up(host, id, &path).await?;
            *ready = true;
        }
        Ok(path)
    }

    /// The set-up state of the agent `id`.
    fn agent(&self, id: &str) -> Arc<Mutex<bool>> {
        let mut agents = self.agents.lock().unwrap();
        agents.entry(id.to_string()).or_default().clone()
    }

    /// Creates the namespace at `path` and starts its relay. A namespace that already exists was
    /// left by a previous daemon process, whose relay died with it: it is deleted first.
    async fn set_up(&self, host: &dyn Host, id: &str, path: &str) -> Result<(), DesktopError> {
        let name = netns_name(id);
        if host.exists(path) {
            delete(host, &name).await?;
        }
        create(host, &name).await?;
        let listener = (self.bind)(Path::new(path)).map_err(|e| relay_error(path, &e))?;
        serve(id, listener).map_err(|e| relay_error(path, &e))
    }
}

#[cfg(test)]
#[path = "registry_net_tests.rs"]
mod tests;
