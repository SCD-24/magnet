//! The process shutdown wiring: loops stop first, then the held VMs hibernate, then the servers
//! are released. No OS signal is involved: the trigger is a oneshot.

mod common;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use common::{shared, Fixture, IMAGE, USER};
use computer_runtime::driver::{DriverError, FakeDriver, Restored, VmDriver, VmSpec};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmState;
use computer_runtime::shutdown::{shutdown_on, stop_servers};
use tokio::sync::{oneshot, watch};

/// The deadline handed to the hibernate step.
const AMPLE: Duration = Duration::from_mins(2);

/// What the world looked like when the hibernate step reached the driver.
#[derive(Debug, PartialEq, Eq)]
struct Seen {
    loop_stopped: bool,
    servers_released: bool,
}

/// Delegates to the fake driver; on `hibernate` records [`Seen`].
struct Witness {
    inner: FakeDriver,
    loop_stopped: Arc<AtomicBool>,
    servers: watch::Receiver<bool>,
    seen: Mutex<Option<Seen>>,
}

#[async_trait]
impl VmDriver for Witness {
    async fn start(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.start(vm).await
    }
    async fn pause(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.pause(vm).await
    }
    async fn resume(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.resume(vm).await
    }
    async fn hibernate(&self, vm: &VmSpec) -> Result<(), DriverError> {
        *self.seen.lock().unwrap() = Some(Seen {
            loop_stopped: self.loop_stopped.load(Ordering::SeqCst),
            servers_released: *self.servers.borrow(),
        });
        self.inner.hibernate(vm).await
    }
    async fn restore(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        self.inner.restore(vm).await
    }
    async fn reset(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.reset(vm).await
    }
    async fn stop(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.stop(vm).await
    }
    async fn archive(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.archive(vm).await
    }
    async fn destroy(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.destroy(vm).await
    }
    async fn restore_archived(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        self.inner.restore_archived(vm).await
    }
    async fn has_vmm(&self, vm: &VmSpec) -> Result<bool, DriverError> {
        self.inner.has_vmm(vm).await
    }
    async fn has_snapshot(&self, vm: &VmSpec) -> Result<bool, DriverError> {
        self.inner.has_snapshot(vm).await
    }
}

/// Sets its flag when dropped, which is when an aborted task's future is dropped.
struct DropFlag(Arc<AtomicBool>);

impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

#[tokio::test]
async fn loops_stop_then_vms_hibernate_then_servers_are_released() {
    let f = Fixture::new();
    let (stop_tx, stop) = stop_servers();
    let loop_stopped = Arc::new(AtomicBool::new(false));
    let witness = Arc::new(Witness {
        inner: FakeDriver::new(),
        loop_stopped: loop_stopped.clone(),
        servers: stop_tx.subscribe(),
        seen: Mutex::new(None),
    });
    let lifecycle = Arc::new(
        Lifecycle::new(
            f.store.clone(),
            witness.clone(),
            f.clock.clone(),
            IMAGE.into(),
        )
        .with_settings(f.store.clone()),
    );
    let up = lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let guard = DropFlag(loop_stopped);
    let looping = tokio::spawn(async move {
        let _guard = guard;
        std::future::pending::<()>().await;
    });
    let (fire, signal) = oneshot::channel::<()>();
    let task = tokio::spawn(shutdown_on(
        async {
            let _ = signal.await;
        },
        vec![looping],
        lifecycle,
        AMPLE,
        stop_tx,
    ));
    let waiting = tokio::spawn(stop.wait());
    tokio::task::yield_now().await;
    assert!(!waiting.is_finished(), "servers released before the signal");

    fire.send(()).unwrap();
    let report = task.await.unwrap();
    waiting.await.unwrap();

    assert_eq!(report.hibernated, 1);
    let row = f.store.rows().into_iter().find(|r| r.id == up.id).unwrap();
    assert_eq!(row.state, VmState::Hibernated);
    let expected = Seen {
        loop_stopped: true,
        servers_released: false,
    };
    assert_eq!(witness.seen.lock().unwrap().take(), Some(expected));
}
