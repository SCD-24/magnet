use std::future::Future;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use tokio::signal::unix::{signal, SignalKind};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::lifecycle::{Lifecycle, ShutdownReport};

#[derive(Clone)]
pub struct StopServers(watch::Receiver<bool>);

impl StopServers {
    pub async fn wait(mut self) {
        let _ = self.0.wait_for(|released| *released).await;
    }
}

#[must_use]
pub fn stop_servers() -> (watch::Sender<bool>, StopServers) {
    let (tx, rx) = watch::channel(false);
    (tx, StopServers(rx))
}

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

pub async fn shutdown_on(
    signal: impl Future<Output = ()>,
    loops: Vec<JoinHandle<()>>,
    lifecycle: Arc<Lifecycle>,
    deadline: Duration,
    release: watch::Sender<bool>,
) -> ShutdownReport {
    signal.await;
    lifecycle.begin_shutdown();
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
