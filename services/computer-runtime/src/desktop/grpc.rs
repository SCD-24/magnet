use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::{
    AgentInputRequest, EnsureDesktopRequest, InstalledDeb, SetClockRequest, SetControlRequest,
    StopDesktopRequest, StreamDesktopRequest, SyncFilesystemsRequest,
};
use service_kit::mtls::MtlsConfig;
use token_verify::keys::KeyState;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::StreamExt;
use tonic::transport::Channel;

use super::channel_cache::{publish_keys, ChannelCache};
use super::{
    deadline, dial, AgentInput, AgentOutput, ClockOutcome, DaemonDialer, DesktopDriver,
    DesktopHandle, DesktopSpec, DesktopStream, InputError, PostRestoreOutcome, ToDesktop,
    UrlDialer, CALLER_NOT_ALLOWED, DESKTOP_FAILED, DISPLAY_MISMATCH, HELD_BY_USER,
    MAX_DAEMON_RESPONSE_BYTES, SET_CLOCK_DEADLINE, STREAM_BUFFER, SYNC_FILESYSTEMS_DEADLINE,
    TOKEN_REFUSAL_PREFIX,
};
use crate::driver::{DriverError, VmSpec};
use crate::packages::DebEntry;

pub struct GrpcDesktopDriver {
    pub(super) dialer: Arc<dyn DaemonDialer>,
    keys: Arc<KeyState>,
    pub(super) ready_wait: dial::ReadyWait,
    pub(super) channels: ChannelCache,
    pub(super) clock_unsupported: Mutex<HashSet<String>>,
    pub(super) post_restore_unsupported: Mutex<HashSet<String>>,
}

impl GrpcDesktopDriver {
    #[must_use]
    pub fn new(
        tls: MtlsConfig,
        url_template: String,
        tls_domain: String,
        keys: Arc<KeyState>,
    ) -> Self {
        let dialer = UrlDialer::new(tls, url_template, tls_domain);
        Self::with_dialer(Arc::new(dialer), keys)
    }

    #[must_use]
    pub fn with_dialer(dialer: Arc<dyn DaemonDialer>, keys: Arc<KeyState>) -> Self {
        Self {
            dialer,
            keys,
            ready_wait: dial::ReadyWait::default(),
            channels: ChannelCache::default(),
            clock_unsupported: Mutex::default(),
            post_restore_unsupported: Mutex::default(),
        }
    }

    #[must_use]
    pub fn with_ready_timeout(mut self, cap: Duration) -> Self {
        self.ready_wait.cap = cap;
        self
    }

    pub(super) async fn client(&self, vm: &VmSpec) -> Result<DesktopClient<Channel>, DriverError> {
        Ok(desktop_client(self.dialer.connect(vm).await?))
    }

    fn clock_unsupported(&self, vm_id: &str) -> ClockOutcome {
        let mut seen = self
            .clock_unsupported
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if seen.insert(vm_id.to_string()) {
            tracing::debug!(
                vm_id,
                "vm-daemon has no SetClock: guest clock left as it is"
            );
        }
        ClockOutcome::Unsupported
    }
}

pub(super) fn unix_nanos(now: SystemTime) -> Result<i64, DriverError> {
    let since = now
        .duration_since(UNIX_EPOCH)
        .map_err(|_| DriverError::new("host clock before the Unix epoch"))?;
    i64::try_from(since.as_nanos()).map_err(|_| DriverError::new("host clock past the year 2262"))
}

pub(super) fn daemon_answered_failure(s: &tonic::Status) -> bool {
    matches!(
        (s.code(), s.message()),
        (tonic::Code::Internal, DESKTOP_FAILED)
            | (tonic::Code::PermissionDenied, CALLER_NOT_ALLOWED)
    )
}

pub(super) fn desktop_client(channel: Channel) -> DesktopClient<Channel> {
    DesktopClient::new(channel).max_decoding_message_size(MAX_DAEMON_RESPONSE_BYTES)
}

pub(super) fn daemon_error(s: &tonic::Status) -> DriverError {
    DriverError::new(format!("vm-daemon: {}", s.code()))
}

fn input_error(s: &tonic::Status) -> InputError {
    let (code, message) = (s.code(), s.message());
    match code {
        tonic::Code::FailedPrecondition if message == HELD_BY_USER => InputError::HeldByUser,
        tonic::Code::FailedPrecondition if message == DISPLAY_MISMATCH => {
            tracing::warn!("vm-daemon refused the input: display_mismatch");
            InputError::DisplayMismatch
        }
        tonic::Code::FailedPrecondition if message.starts_with(TOKEN_REFUSAL_PREFIX) => {
            tracing::warn!(reason = message, "vm-daemon refused the action token");
            InputError::TokenRefused
        }
        tonic::Code::InvalidArgument => InputError::Rejected,
        _ if daemon_answered_failure(s) => InputError::Failed(daemon_error(s)),
        _ => InputError::Driver(daemon_error(s)),
    }
}

async fn pump_to_daemon(
    keys: Arc<KeyState>,
    channel: Channel,
    mut to_rx: mpsc::Receiver<ToDesktop>,
    out: mpsc::Sender<StreamDesktopRequest>,
) {
    while let Some(item) = to_rx.recv().await {
        let (data, control_token) = match item {
            ToDesktop::Data(data) => (data, String::new()),
            ToDesktop::ControlToken(token) => {
                publish_keys(&keys, channel.clone()).await;
                (Vec::new(), token)
            }
        };
        let req = StreamDesktopRequest {
            agent_id: String::new(),
            data,
            control_token,
        };
        if out.send(req).await.is_err() {
            break;
        }
    }
}

#[async_trait]
impl DesktopDriver for GrpcDesktopDriver {
    async fn ready(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let epoch = self.channels.epoch();
        let channel = dial::wait_ready(self.dialer.as_ref(), vm, self.ready_wait).await?;
        self.channels.put(&vm.id, epoch, channel);
        Ok(())
    }

    fn forget(&self, vm_id: &str) {
        self.channels.forget(vm_id);
        self.clock_unsupported
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(vm_id);
        self.post_restore_unsupported
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(vm_id);
    }

    async fn post_restore(
        &self,
        vm: &VmSpec,
        now: SystemTime,
    ) -> Result<PostRestoreOutcome, DriverError> {
        self.call_post_restore(vm, now).await
    }

    async fn set_clock(&self, vm: &VmSpec, now: SystemTime) -> Result<ClockOutcome, DriverError> {
        let request = SetClockRequest {
            unix_nanos: unix_nanos(now)?,
        };
        let call = self
            .channels
            .idempotent(self.dialer.as_ref(), vm, |channel| async move {
                desktop_client(channel).set_clock(request).await
            });
        let answer = tokio::time::timeout(SET_CLOCK_DEADLINE, call)
            .await
            .map_err(|_| DriverError::new("vm-daemon: set_clock deadline exceeded"))??;
        match answer {
            Ok(r) => Ok(ClockOutcome::Answered {
                applied: r.into_inner().applied,
            }),
            Err(s) if s.code() == tonic::Code::Unimplemented => Ok(self.clock_unsupported(&vm.id)),
            Err(s) => Err(daemon_error(&s)),
        }
    }

    async fn sync_filesystems(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let call = self
            .channels
            .idempotent(self.dialer.as_ref(), vm, |channel| async move {
                desktop_client(channel)
                    .sync_filesystems(SyncFilesystemsRequest {})
                    .await
            });
        tokio::time::timeout(SYNC_FILESYSTEMS_DEADLINE, call)
            .await
            .map_err(|_| DriverError::new("vm-daemon: sync_filesystems deadline exceeded"))??
            .map_err(|s| daemon_error(&s))?;
        Ok(())
    }

    async fn agent_input(
        &self,
        vm: &VmSpec,
        input: &AgentInput,
    ) -> Result<AgentOutput, InputError> {
        let request = AgentInputRequest {
            agent_id: input.agent_id.clone(),
            display: input.display,
            kind: input.kind.clone(),
            args: input.args.clone(),
            execution_token: input.execution_token.clone(),
            tool_ref: input.tool_ref.clone(),
            arguments: input.arguments.clone(),
            destination: input.destination.clone(),
            credential_handle: input.credential_handle.clone(),
        };
        let call = async {
            let keyed = self.channels.keyed(self.dialer.as_ref(), vm, &self.keys);
            let channel = keyed.await.map_err(InputError::Driver)?;
            let sent = desktop_client(channel).agent_input(request).await;
            sent.map_err(|s| input_error(&s))
        };
        let res = deadline::within(deadline::input_deadline(&input.kind), call)
            .await
            .unwrap_or_else(|| {
                let late = DriverError::new("vm-daemon: input deadline exceeded");
                Err(InputError::Driver(late))
            });
        if matches!(res, Err(InputError::Driver(_))) {
            self.channels.evict(&vm.id);
        }
        let r = res?.into_inner();
        Ok(AgentOutput {
            result: r.result,
            content_type: r.content_type,
            installed_debs: r.installed_debs.into_iter().map(deb_of).collect(),
        })
    }

    async fn set_control(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        held_by_user: bool,
    ) -> Result<(), DriverError> {
        let request = SetControlRequest {
            agent_id: agent_id.to_string(),
            held_by_user,
        };
        self.channels
            .idempotent(self.dialer.as_ref(), vm, |channel| {
                let request = request.clone();
                async move { desktop_client(channel).set_control(request).await }
            })
            .await?
            .map_err(|s| daemon_error(&s))?;
        Ok(())
    }

    async fn ensure(
        &self,
        vm: &VmSpec,
        desktop: &DesktopSpec,
    ) -> Result<DesktopHandle, DriverError> {
        let request = EnsureDesktopRequest {
            agent_id: desktop.agent_id.clone(),
            kind: vm.kind.to_proto() as i32,
            shared_enabled: desktop.shared_enabled,
            display: desktop.display,
        };
        let res = self
            .channels
            .idempotent(self.dialer.as_ref(), vm, |channel| {
                let request = request.clone();
                async move { desktop_client(channel).ensure_desktop(request).await }
            })
            .await?
            .map_err(|s| daemon_error(&s))?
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
            .map_err(|s| DriverError::new(format!("vm-daemon: {}", s.code())))?;
        Ok(())
    }

    async fn open_stream(&self, vm: &VmSpec, agent_id: &str) -> Result<DesktopStream, DriverError> {
        let channel = self.dialer.connect(vm).await?;
        publish_keys(&self.keys, channel.clone()).await;
        let (to_desktop, to_rx) = mpsc::channel::<ToDesktop>(STREAM_BUFFER);
        let (out_tx, out_rx) = mpsc::channel(STREAM_BUFFER);
        let first = StreamDesktopRequest {
            agent_id: agent_id.to_string(),
            data: Vec::new(),
            control_token: String::new(),
        };
        let outbound = tokio_stream::once(first).chain(ReceiverStream::new(out_rx));
        tokio::spawn(pump_to_daemon(
            self.keys.clone(),
            channel.clone(),
            to_rx,
            out_tx,
        ));
        let mut inbound = desktop_client(channel)
            .stream_desktop(outbound)
            .await
            .map_err(|s| DriverError::new(format!("vm-daemon: {}", s.code())))?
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

fn deb_of(d: InstalledDeb) -> DebEntry {
    DebEntry {
        package: d.package,
        version: d.version,
        path: d.path,
        sha256: d.sha256,
    }
}
