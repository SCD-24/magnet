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

const NETNS_DIR: &str = "/run/netns";
const NETNS_PREFIX: &str = "magnet-reg-";
const RELAY_NAME: &str = "registries";

pub(crate) type Bind = fn(&Path) -> io::Result<std::net::TcpListener>;

pub(crate) fn netns_name(id: &str) -> String {
    format!("{NETNS_PREFIX}{id}")
}

pub(crate) fn netns_path(id: &str) -> String {
    format!("{NETNS_DIR}/{}", netns_name(id))
}

pub(crate) fn head_line(id: &str) -> Vec<u8> {
    format!("MAGNET-AGENT {} nocred\r\n", id.to_ascii_uppercase()).into_bytes()
}

struct FixedHead(Vec<u8>);

#[async_trait]
impl Head for FixedHead {
    async fn head(&self, _ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        Some(self.0.clone())
    }
}

async fn create(host: &dyn Host, name: &str) -> Result<(), DesktopError> {
    run_ok(host, &Cmd::new("ip", ["netns", "add", name])).await?;
    run_ok(
        host,
        &Cmd::new("ip", ["-n", name, "link", "set", "lo", "up"]),
    )
    .await
}

async fn delete(host: &dyn Host, name: &str) -> Result<(), DesktopError> {
    run_ok(host, &Cmd::new("ip", ["netns", "delete", name])).await
}

pub(crate) fn bind_in_netns(netns: &Path) -> io::Result<std::net::TcpListener> {
    let netns = netns.to_path_buf();
    let thread = std::thread::Builder::new()
        .name("registries-bind".into())
        .spawn(move || bind_here(&netns))?;
    thread
        .join()
        .map_err(|_| io::Error::other("the registries bind thread panicked"))?
}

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

fn relay_error(path: &str, e: &io::Error) -> DesktopError {
    DesktopError::Host(HostError(format!(
        "cannot start the registries relay in {path}: {e}"
    )))
}

#[derive(Debug)]
pub(crate) struct Namespaces {
    bind: Bind,
    agents: StdMutex<HashMap<String, Arc<Mutex<bool>>>>,
}

impl Default for Namespaces {
    fn default() -> Self {
        Self::with_bind(bind_in_netns)
    }
}

impl Namespaces {
    pub(crate) fn with_bind(bind: Bind) -> Self {
        Self {
            bind,
            agents: StdMutex::new(HashMap::new()),
        }
    }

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

    fn agent(&self, id: &str) -> Arc<Mutex<bool>> {
        let mut agents = self.agents.lock().unwrap();
        agents.entry(id.to_string()).or_default().clone()
    }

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
