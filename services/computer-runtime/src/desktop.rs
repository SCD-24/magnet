//! The seam to the in-VM daemon's per-agent desktops. `GrpcDesktopDriver` calls the VM
//! daemon's mTLS `Desktop` service; `FakeDesktopDriver` is the in-memory test double.

// Test double: its mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::{
    EnsureDesktopRequest, SetControlRequest, StopDesktopRequest, StreamDesktopRequest,
};
use service_kit::mtls::MtlsConfig;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::StreamExt;
use tonic::transport::Endpoint;

use crate::driver::{DriverError, VmSpec};

/// How long connecting to a VM daemon may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Placeholder in the daemon URL template that is replaced by the VM id.
pub const VM_ID_PLACEHOLDER: &str = "{vm_id}";
/// Chunks buffered in each direction of a desktop stream.
pub const STREAM_BUFFER: usize = 32;
/// What the fake desktop sends first: an RFB protocol version banner.
pub const FAKE_RFB_BANNER: &[u8] = b"RFB 003.008\n";

/// A byte relay to one agent's VNC socket. Dropping `to_desktop` closes the desktop side;
/// `from_desktop` ends when the desktop closes.
#[derive(Debug)]
pub struct DesktopStream {
    /// Bytes for the desktop.
    pub to_desktop: mpsc::Sender<Vec<u8>>,
    /// Bytes from the desktop.
    pub from_desktop: mpsc::Receiver<Vec<u8>>,
}

/// What the daemon must bring up for one agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopSpec {
    /// The agent (ULID).
    pub agent_id: String,
    /// X display number from `computer.desktop.display`.
    pub display: i32,
    /// Whether the VM's agents may use `/shared`.
    pub shared_enabled: bool,
}

/// A running desktop, as reported by the daemon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopHandle {
    /// Linux user the desktop runs as.
    pub user: String,
    /// X display number.
    pub display: i32,
    /// Absolute path of the VNC unix socket inside the VM.
    pub vnc_socket: String,
}

/// Starts and stops agent desktops inside a VM. Operations must be idempotent.
#[async_trait]
pub trait DesktopDriver: Send + Sync {
    /// Makes the agent's desktop exist and run.
    async fn ensure(
        &self,
        vm: &VmSpec,
        desktop: &DesktopSpec,
    ) -> Result<DesktopHandle, DriverError>;
    /// Stops the agent's desktop; its user and home stay.
    async fn stop(&self, vm: &VmSpec, agent_id: &str) -> Result<(), DriverError>;
    /// Opens a byte relay to the agent's running desktop (its VNC socket).
    async fn open_stream(&self, vm: &VmSpec, agent_id: &str) -> Result<DesktopStream, DriverError>;
    /// Tells the daemon whether the user holds the agent's input lock, so it refuses the
    /// agent's input meanwhile.
    async fn set_control(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        held_by_user: bool,
    ) -> Result<(), DriverError>;
}

/// Talks to the VM daemon of each VM over mTLS.
pub struct GrpcDesktopDriver {
    tls: MtlsConfig,
    url_template: String,
    tls_domain: String,
}

impl GrpcDesktopDriver {
    /// `url_template` is the daemon's gRPC URL with `{vm_id}` standing for the VM id;
    /// `tls_domain` is the server name its certificate must carry.
    #[must_use]
    pub fn new(tls: MtlsConfig, url_template: String, tls_domain: String) -> Self {
        Self {
            tls,
            url_template,
            tls_domain,
        }
    }

    async fn client(
        &self,
        vm: &VmSpec,
    ) -> Result<DesktopClient<tonic::transport::Channel>, DriverError> {
        let fail = |e: &dyn std::fmt::Display| DriverError(format!("vm-daemon: {e}"));
        let url = self.url_template.replace(VM_ID_PLACEHOLDER, &vm.id);
        let channel = Endpoint::from_shared(url)
            .map_err(|e| fail(&e))?
            .tls_config(self.tls.client_tls(&self.tls_domain))
            .map_err(|e| fail(&e))?
            .connect_timeout(CONNECT_TIMEOUT)
            .connect()
            .await
            .map_err(|e| fail(&e))?;
        Ok(DesktopClient::new(channel))
    }
}

#[async_trait]
impl DesktopDriver for GrpcDesktopDriver {
    async fn set_control(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        held_by_user: bool,
    ) -> Result<(), DriverError> {
        self.client(vm)
            .await?
            .set_control(SetControlRequest {
                agent_id: agent_id.to_string(),
                held_by_user,
            })
            .await
            .map_err(|s| DriverError(format!("vm-daemon: {}", s.code())))?;
        Ok(())
    }

    async fn ensure(
        &self,
        vm: &VmSpec,
        desktop: &DesktopSpec,
    ) -> Result<DesktopHandle, DriverError> {
        let res = self
            .client(vm)
            .await?
            .ensure_desktop(EnsureDesktopRequest {
                agent_id: desktop.agent_id.clone(),
                kind: vm.kind.to_proto() as i32,
                shared_enabled: desktop.shared_enabled,
                display: desktop.display,
            })
            .await
            .map_err(|s| DriverError(format!("vm-daemon: {}", s.code())))?
            .into_inner();
        Ok(DesktopHandle {
            user: res.user,
            display: res.display,
            vnc_socket: res.vnc_socket,
        })
    }

    async fn stop(&self, vm: &VmSpec, agent_id: &str) -> Result<(), DriverError> {
        self.client(vm)
            .await?
            .stop_desktop(StopDesktopRequest {
                agent_id: agent_id.to_string(),
            })
            .await
            .map_err(|s| DriverError(format!("vm-daemon: {}", s.code())))?;
        Ok(())
    }

    async fn open_stream(&self, vm: &VmSpec, agent_id: &str) -> Result<DesktopStream, DriverError> {
        let mut client = self.client(vm).await?;
        let (to_desktop, to_rx) = mpsc::channel::<Vec<u8>>(STREAM_BUFFER);
        let first = StreamDesktopRequest {
            agent_id: agent_id.to_string(),
            data: Vec::new(),
        };
        let outbound = tokio_stream::once(first).chain(ReceiverStream::new(to_rx).map(|data| {
            StreamDesktopRequest {
                agent_id: String::new(),
                data,
            }
        }));
        let mut inbound = client
            .stream_desktop(outbound)
            .await
            .map_err(|s| DriverError(format!("vm-daemon: {}", s.code())))?
            .into_inner();
        let (from_tx, from_desktop) = mpsc::channel(STREAM_BUFFER);
        tokio::spawn(async move {
            while let Ok(Some(m)) = inbound.message().await {
                if from_tx.send(m.data).await.is_err() {
                    break;
                }
            }
        });
        Ok(DesktopStream {
            to_desktop,
            from_desktop,
        })
    }
}

/// One recorded desktop driver call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopCall {
    /// `ensure` or `stop`.
    pub op: &'static str,
    /// The VM the call was for.
    pub vm_id: String,
    /// The agent the call was for.
    pub agent_id: String,
    /// The `shared_enabled` an `ensure` was given; false for `stop`.
    pub shared_enabled: bool,
    /// The display an `ensure` was given; 0 for `stop`.
    pub display: i32,
    /// The flag a `set_control` was given; false otherwise.
    pub held_by_user: bool,
}

/// A desktop driver that records calls and can be told to fail.
#[derive(Debug, Default)]
pub struct FakeDesktopDriver {
    calls: Mutex<Vec<DesktopCall>>,
    failing: Mutex<HashSet<&'static str>>,
    received: Arc<Mutex<Vec<u8>>>,
}

impl FakeDesktopDriver {
    /// A driver whose operations all succeed.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Makes every `op` call fail until `succeed_on` is called for it.
    pub fn fail_on(&self, op: &'static str) {
        self.failing.lock().unwrap().insert(op);
    }

    /// Stops failing `op`.
    pub fn succeed_on(&self, op: &'static str) {
        self.failing.lock().unwrap().remove(op);
    }

    /// Every call so far, in order.
    #[must_use]
    pub fn calls(&self) -> Vec<DesktopCall> {
        self.calls.lock().unwrap().clone()
    }

    /// Every byte the streams opened so far delivered to the fake desktop.
    #[must_use]
    pub fn received(&self) -> Vec<u8> {
        self.received.lock().unwrap().clone()
    }

    fn record(&self, call: DesktopCall) -> Result<(), DriverError> {
        let op = call.op;
        self.calls.lock().unwrap().push(call);
        if self.failing.lock().unwrap().contains(op) {
            return Err(DriverError(format!("{op} failed")));
        }
        Ok(())
    }
}

/// The user the fake reports for an agent, mirroring the daemon's naming.
#[must_use]
pub fn fake_user(agent_id: &str) -> String {
    format!("agent-{}", agent_id.to_ascii_lowercase())
}

#[async_trait]
impl DesktopDriver for FakeDesktopDriver {
    async fn ensure(
        &self,
        vm: &VmSpec,
        desktop: &DesktopSpec,
    ) -> Result<DesktopHandle, DriverError> {
        self.record(DesktopCall {
            op: "ensure",
            vm_id: vm.id.clone(),
            agent_id: desktop.agent_id.clone(),
            shared_enabled: desktop.shared_enabled,
            display: desktop.display,
            held_by_user: false,
        })?;
        let user = fake_user(&desktop.agent_id);
        Ok(DesktopHandle {
            vnc_socket: format!("/run/magnet/{user}/vnc.sock"),
            user,
            display: desktop.display,
        })
    }

    async fn stop(&self, vm: &VmSpec, agent_id: &str) -> Result<(), DriverError> {
        self.record(DesktopCall {
            op: "stop",
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            shared_enabled: false,
            display: 0,
            held_by_user: false,
        })
    }

    async fn set_control(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        held_by_user: bool,
    ) -> Result<(), DriverError> {
        self.record(DesktopCall {
            op: "set_control",
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            shared_enabled: false,
            display: 0,
            held_by_user,
        })
    }

    /// The fake desktop sends [`FAKE_RFB_BANNER`] and records every byte it is given.
    async fn open_stream(&self, vm: &VmSpec, agent_id: &str) -> Result<DesktopStream, DriverError> {
        self.record(DesktopCall {
            op: "open_stream",
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            shared_enabled: false,
            display: 0,
            held_by_user: false,
        })?;
        let (to_desktop, mut to_rx) = mpsc::channel::<Vec<u8>>(STREAM_BUFFER);
        let (from_tx, from_desktop) = mpsc::channel(STREAM_BUFFER);
        let received = self.received.clone();
        tokio::spawn(async move {
            if from_tx.send(FAKE_RFB_BANNER.to_vec()).await.is_err() {
                return;
            }
            while let Some(data) = to_rx.recv().await {
                received.lock().unwrap().extend_from_slice(&data);
            }
        });
        Ok(DesktopStream {
            to_desktop,
            from_desktop,
        })
    }
}
