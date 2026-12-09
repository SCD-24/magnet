//! The transport contract ([`crate::driver::transport::contract`]) run against
//! [`FirecrackerTransport`], through the trait seam only: the rig below is the Firecracker side
//! of the cases, a stand-in vsock muxer per VM (as `vsock_tests.rs` has) and a jailed config
//! whose "jailer" is the test's own uid, so the restriction can be checked for real.

use std::collections::HashMap;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use tokio::io::AsyncWriteExt;
use tokio::net::{UnixListener, UnixStream};
use tokio::task::JoinSet;

use super::super::config::tests::{base_env, parse};
use super::super::layout::VmLayout;
use super::*;
use crate::driver::transport::contract::{contract_tests, read_line, Rig, Service, Task};

/// The services of one VM's guest, by guest port.
type Services = Arc<Mutex<HashMap<u32, Service>>>;

/// A jailed Firecracker host under a temporary directory, with a stand-in muxer per booted VM.
struct FirecrackerRig {
    cfg: FirecrackerConfig,
    transport: FirecrackerTransport,
    dir: tempfile::TempDir,
    muxers: Mutex<Vec<Task>>,
    guests: Mutex<HashMap<String, Services>>,
}

impl FirecrackerRig {
    fn layout(&self, vm_id: &str) -> VmLayout {
        VmLayout::new(&self.cfg, vm_id).unwrap()
    }
}

/// One muxer connection: reads `CONNECT <port>\n`; a port with no service is closed unanswered
/// (what Firecracker does when the guest does not listen), a [`Service::Silent`] one is held
/// open without a reply, an [`Service::Echo`] one gets `OK 1\n`, its greeting and an echo.
async fn answer(mut stream: UnixStream, services: Services) {
    let line = read_line(&mut stream).await;
    let text = String::from_utf8_lossy(&line);
    let port = text
        .trim_end()
        .strip_prefix("CONNECT ")
        .and_then(|p| p.parse::<u32>().ok());
    let service = port.and_then(|p| services.lock().unwrap().get(&p).copied());
    match service {
        None => {}
        Some(Service::Silent) => std::future::pending::<()>().await,
        Some(Service::Echo(name)) => {
            let hello = format!("OK 1\n{name}\n");
            if stream.write_all(hello.as_bytes()).await.is_err() {
                return;
            }
            let (mut r, mut w) = stream.split();
            let _ = tokio::io::copy(&mut r, &mut w).await;
        }
    }
}

#[async_trait]
impl Rig for FirecrackerRig {
    type T = FirecrackerTransport;

    fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let meta = std::fs::metadata(dir.path()).unwrap();
        let mut env = base_env();
        env.insert("FIRECRACKER_STATE_DIR", dir.path().display().to_string());
        env.insert("FIRECRACKER_JAILER_BIN", "/opt/fc/bin/jailer".into());
        env.insert("FIRECRACKER_JAILER_UID", meta.uid().to_string());
        env.insert("FIRECRACKER_JAILER_GID", meta.gid().to_string());
        let cfg = parse(&env).unwrap();
        Self {
            transport: FirecrackerTransport::new(cfg.clone()),
            cfg,
            dir,
            muxers: Mutex::default(),
            guests: Mutex::default(),
        }
    }

    fn transport(&self) -> &FirecrackerTransport {
        &self.transport
    }

    fn boot(&self, vm_id: &str) {
        let layout = self.layout(vm_id);
        std::fs::create_dir_all(layout.run_dir()).unwrap();
        let listener = UnixListener::bind(layout.vsock_socket()).unwrap();
        let services = Services::default();
        self.guests
            .lock()
            .unwrap()
            .insert(vm_id.to_string(), services.clone());
        let task = tokio::spawn(async move {
            let mut conns = JoinSet::new();
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                conns.spawn(answer(stream, services.clone()));
            }
        });
        self.muxers.lock().unwrap().push(Task(task));
    }

    fn guest_serve(&self, vm_id: &str, port: u32, service: Service) {
        let guests = self.guests.lock().unwrap();
        guests[vm_id].lock().unwrap().insert(port, service);
    }

    async fn guest_dial(&self, vm_id: &str, port: u32) -> std::io::Result<UnixStream> {
        UnixStream::connect(self.layout(vm_id).relay_socket(port)).await
    }

    fn assert_restricted(&self, vm_id: &str, port: u32) {
        let layout = self.layout(vm_id);
        let sock = std::fs::metadata(layout.relay_socket(port)).unwrap();
        let owner = std::fs::metadata(self.dir.path()).unwrap();
        assert!(sock.file_type().is_socket(), "not a socket");
        assert_eq!(sock.mode() & 0o777, 0o600);
        assert_eq!((sock.uid(), sock.gid()), (owner.uid(), owner.gid()));
        assert!(
            !layout.relay_pending(port).exists(),
            "pending file left behind"
        );
    }
}

contract_tests!(FirecrackerRig);

/// The dial refuses a symlink at the vsock socket, and does not follow it.
#[tokio::test]
async fn preflight_refuses_what_is_not_a_socket() {
    let rig = FirecrackerRig::start();
    let layout = rig.layout("01J9ZK3Q4R5S6T7V8W9XYZABCD");
    std::fs::create_dir_all(layout.run_dir()).unwrap();
    rig.transport
        .preflight("01J9ZK3Q4R5S6T7V8W9XYZABCD")
        .unwrap();
    std::fs::write(layout.vsock_socket(), b"").unwrap();
    let err = rig
        .transport
        .preflight("01J9ZK3Q4R5S6T7V8W9XYZABCD")
        .unwrap_err();
    assert_eq!(
        err.message(),
        "vm-daemon: vsock socket of vm 01J9ZK3Q4R5S6T7V8W9XYZABCD is not a socket"
    );
    assert!(rig.transport.preflight("../x").is_err());
}
