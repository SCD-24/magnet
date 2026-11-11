//! Process shutdown: on SIGTERM or SIGINT the background loops stop, the VMs this process holds
//! are hibernated within the deadline, and only then are the servers released to shut down.

use std::future::Future;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use tokio::signal::unix::{signal, SignalKind};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::lifecycle::{Lifecycle, ShutdownReport};

/// Resolves once the servers may shut down; cloneable, one clone per server.
#[derive(Clone)]
pub struct StopServers(watch::Receiver<bool>);

impl StopServers {
    /// Completes when [`shutdown_on`] has finished the hibernate step (or was dropped).
    pub async fn wait(mut self) {
        let _ = self.0.wait_for(|released| *released).await;
    }
}

/// The sender [`shutdown_on`] releases the servers with, and the future source the servers wait on.
#[must_use]
pub fn stop_servers() -> (watch::Sender<bool>, StopServers) {
    let (tx, rx) = watch::channel(false);
    (tx, StopServers(rx))
}

/// Installs the SIGTERM and SIGINT handlers now and returns a future that completes on the
/// first of them. Installing eagerly means a signal sent after this returns is never missed.
///
/// # Errors
/// When the OS refuses to register a handler.
pub fn termination_signal() -> io::Result<impl Future<Output = ()>> {
    let mut term = signal(SignalKind::terminate())?;
    let mut int = signal(SignalKind::interrupt())?;
    Ok(async move {
        tokio::select! {
            _ = term.recv() => tracing::info!("SIGTERM received, shutting down"),
            _ = int.recv() => tracing::info!("SIGINT received, shutting down"),
        }
    })
}

/// Waits for `signal`, then in order: aborts `loops` and waits until each has stopped (so
/// nothing pauses, wakes or resets a VM underneath the hibernate), hibernates the held VMs
/// within `deadline`, and releases the servers through `release`. Returns the hibernate report.
pub async fn shutdown_on(
    signal: impl Future<Output = ()>,
    loops: Vec<JoinHandle<()>>,
    lifecycle: Arc<Lifecycle>,
    deadline: Duration,
    release: watch::Sender<bool>,
) -> ShutdownReport {
    signal.await;
    for handle in &loops {
        handle.abort();
    }
    for handle in loops {
        let _ = handle.await;
    }
    let report = lifecycle.hibernate_held(deadline).await;
    release.send_replace(true);
    report
}
