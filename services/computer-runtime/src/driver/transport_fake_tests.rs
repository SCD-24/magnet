//! The transport contract run against an in-memory transport, so the cases are checked with no
//! sockets and no launcher: a second implementation that the same cases must accept, and the
//! shape a new launcher's rig can copy. Streams are `tokio::io::duplex` pairs.

use std::collections::{HashMap, HashSet};
use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncWriteExt, DuplexStream};
use tokio::sync::mpsc;

use super::contract::{contract_tests, read_line, Rig, Service};
use super::*;

/// Buffer of each in-memory stream.
const PIPE: usize = 64 * 1024;

/// What the fake host keeps: the VMs booted, their guest services, and each listener by
/// `(vm, port)` with a generation so a dropped listener never removes its replacement.
#[derive(Default)]
struct Host {
    booted: HashSet<String>,
    services: HashMap<(String, u32), Service>,
    listeners: HashMap<(String, u32), (u64, mpsc::UnboundedSender<DuplexStream>)>,
    generation: u64,
}

type Shared = Arc<Mutex<Host>>;

struct FakeTransport(Shared);

struct FakeListener {
    key: (String, u32),
    generation: u64,
    incoming: mpsc::UnboundedReceiver<DuplexStream>,
    host: Shared,
}

impl Drop for FakeListener {
    fn drop(&mut self) {
        let mut host = self.host.lock().unwrap();
        if host.listeners.get(&self.key).map(|(g, _)| *g) == Some(self.generation) {
            host.listeners.remove(&self.key);
        }
    }
}

#[async_trait]
impl GuestListener for FakeListener {
    type Stream = DuplexStream;

    async fn accept(&mut self) -> io::Result<DuplexStream> {
        match self.incoming.recv().await {
            Some(guest) => Ok(guest),
            // Replaced by a newer listener: this one never hears from a guest again.
            None => std::future::pending().await,
        }
    }
}

#[async_trait]
impl GuestTransport for FakeTransport {
    type Stream = DuplexStream;
    type Listener = FakeListener;

    async fn connect(&self, vm_id: &str, port: u32, timeout: Duration) -> io::Result<DuplexStream> {
        let service = {
            let host = self.0.lock().unwrap();
            if !host.booted.contains(vm_id) {
                return Err(io::ErrorKind::NotFound.into());
            }
            host.services.get(&(vm_id.to_string(), port)).copied()
        };
        match service {
            None => Err(io::ErrorKind::ConnectionRefused.into()),
            Some(Service::Silent) => {
                let never = std::future::pending::<io::Result<DuplexStream>>();
                tokio::time::timeout(timeout, never)
                    .await
                    .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?
            }
            Some(Service::Echo(name)) => {
                let (host_end, mut guest_end) = tokio::io::duplex(PIPE);
                tokio::spawn(async move {
                    let hello = format!("{name}\n");
                    if guest_end.write_all(hello.as_bytes()).await.is_ok() {
                        let (mut r, mut w) = tokio::io::split(guest_end);
                        let _ = tokio::io::copy(&mut r, &mut w).await;
                    }
                });
                Ok(host_end)
            }
        }
    }

    fn listen(&self, vm_id: &str, port: u32) -> Result<FakeListener, DriverError> {
        check_relay_port(port)?;
        let valid = !vm_id.is_empty()
            && vm_id.len() <= 64
            && vm_id
                .bytes()
                .all(|b| b.is_ascii_digit() || b.is_ascii_uppercase());
        if !valid {
            return Err(DriverError::new(format!("invalid vm id {vm_id:?}")));
        }
        let key = (vm_id.to_string(), port);
        let (tx, incoming) = mpsc::unbounded_channel();
        let mut host = self.0.lock().unwrap();
        host.generation += 1;
        let generation = host.generation;
        host.listeners.insert(key.clone(), (generation, tx));
        Ok(FakeListener {
            key,
            generation,
            incoming,
            host: Arc::clone(&self.0),
        })
    }
}

struct FakeRig {
    host: Shared,
    transport: FakeTransport,
}

#[async_trait]
impl Rig for FakeRig {
    type T = FakeTransport;

    fn start() -> Self {
        let host = Shared::default();
        Self {
            transport: FakeTransport(Arc::clone(&host)),
            host,
        }
    }

    fn transport(&self) -> &FakeTransport {
        &self.transport
    }

    fn boot(&self, vm_id: &str) {
        self.host.lock().unwrap().booted.insert(vm_id.to_string());
    }

    fn guest_serve(&self, vm_id: &str, port: u32, service: Service) {
        let mut host = self.host.lock().unwrap();
        host.services.insert((vm_id.to_string(), port), service);
    }

    async fn guest_dial(&self, vm_id: &str, port: u32) -> io::Result<DuplexStream> {
        let host = self.host.lock().unwrap();
        let (_, tx) = host
            .listeners
            .get(&(vm_id.to_string(), port))
            .ok_or_else(|| io::Error::from(io::ErrorKind::ConnectionRefused))?;
        let (guest_end, host_end) = tokio::io::duplex(PIPE);
        tx.send(host_end)
            .map_err(|_| io::Error::from(io::ErrorKind::ConnectionRefused))?;
        Ok(guest_end)
    }

    fn assert_restricted(&self, vm_id: &str, port: u32) {
        // Nothing to restrict in memory: a listener exists only for the VM and port it names.
        let host = self.host.lock().unwrap();
        assert!(host.listeners.contains_key(&(vm_id.to_string(), port)));
    }
}

contract_tests!(FakeRig);

/// The greeting reader the contract uses sees exactly one line of a fake service.
#[tokio::test]
async fn the_fake_service_greets_with_one_line() {
    let rig = FakeRig::start();
    rig.boot("01J9ZK3Q4R5S6T7V8W9XYZABCD");
    rig.guest_serve(
        "01J9ZK3Q4R5S6T7V8W9XYZABCD",
        DAEMON_PORT,
        Service::Echo("x"),
    );
    let mut s = rig
        .transport()
        .connect(
            "01J9ZK3Q4R5S6T7V8W9XYZABCD",
            DAEMON_PORT,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    assert_eq!(read_line(&mut s).await, b"x\n");
}
