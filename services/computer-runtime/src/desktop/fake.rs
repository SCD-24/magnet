#![allow(clippy::missing_panics_doc)]
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use async_trait::async_trait;
use tokio::sync::mpsc;

use super::{
    AgentInput, AgentOutput, ClockOutcome, DesktopDriver, DesktopHandle, DesktopSpec,
    DesktopStream, GuestIdentity, InputError, PostRestoreOutcome, Reinstall, ToDesktop,
    FAKE_RFB_BANNER, STREAM_BUFFER,
};
use crate::driver::{DriverError, VmSpec};
use crate::packages::FailedPackage;
mod controls;
mod repo_facts;
mod seams;
mod verify;
mod workspace;

pub use repo_facts::RepoFactsCall;
pub use verify::VerifyCall;
pub use workspace::{WorkspaceCall, FAKE_BASE_SHA};

pub const FAKE_EXEC_RESULT: &[u8] = br#"{"exit_code":0,"stdout":"fake-exec","stderr":""}"#;
pub const FAKE_INSTALL_RESULT: &[u8] = br#"{"installed":[],"exit_code":0,"output_tail":""}"#;
pub const FAKE_UI_TREE_RESULT: &[u8] = br#"{"role":"desktop","children":[]}"#;
pub const FAKE_SCREENSHOT_RESULT: &[u8] = b"\x89PNG\r\n\x1a\nfake";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopCall {
    pub op: &'static str,
    pub vm_id: String,
    pub agent_id: String,
    pub shared_enabled: bool,
    pub display: i32,
    pub held_by_user: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClockCall {
    pub op: &'static str,
    pub vm_id: String,
    pub readies: usize,
}

#[derive(Debug, Default)]
struct FakeClock {
    readies: HashMap<String, usize>,
    calls: Vec<ClockCall>,
    identity: Option<GuestIdentity>,
}

impl FakeClock {
    fn record(&mut self, op: &'static str, vm_id: &str) {
        let readies = self.readies.get(vm_id).copied().unwrap_or_default();
        let vm_id = vm_id.to_string();
        self.calls.push(ClockCall { op, vm_id, readies });
    }
}

#[derive(Debug, Default)]
pub struct FakeDesktopDriver {
    calls: Mutex<Vec<DesktopCall>>,
    failing: Mutex<HashSet<&'static str>>,
    received: Arc<Mutex<Vec<u8>>>,
    inputs: Mutex<Vec<FakeInput>>,
    held_by_user: Mutex<bool>,
    input_delay: Mutex<Duration>,
    stop_programs_delay: Mutex<Duration>,
    output_override: Mutex<Option<AgentOutput>>,
    ready_delay: Mutex<Duration>,
    set_clock_delay: Mutex<Duration>,
    sync_delay: Mutex<Duration>,
    packages: Mutex<FakePackages>,
    debs: Mutex<seams::debs::FakeDebs>,
    programs: Mutex<super::fake_programs::RunningPrograms>,
    replayed: Mutex<super::fake_programs::ReplayedPrograms>,
    log_marks: Mutex<super::fake_programs::LogMarks>,
    workspaces: Mutex<workspace::FakeWorkspaces>,
    verify: Mutex<verify::FakeVerify>,
    repo_facts: Mutex<repo_facts::FakeRepoFacts>,
    forgotten: Mutex<Vec<String>>,
    clock: Mutex<FakeClock>,
}

#[derive(Debug, Default)]
struct FakePackages {
    installed: HashSet<String>,
    failing: HashMap<String, String>,
    busy: usize,
    check_delay: Duration,
    reinstall_delay: Duration,
    checks: Vec<Vec<String>>,
    reinstalls: Vec<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FakeInput {
    pub vm_id: String,
    pub agent_id: String,
    pub display: i32,
    pub kind: String,
    pub args: Vec<String>,
    pub execution_token: String,
    pub tool_ref: String,
    pub arguments: Vec<u8>,
}

impl FakePackages {
    fn reinstall(&mut self, packages: &[String]) -> Reinstall {
        self.reinstalls.push(packages.to_vec());
        let mut out = Reinstall::default();
        for name in packages {
            if self.installed.contains(name) {
                out.present.push(name.clone());
            } else if let Some(reason) = self.failing.get(name) {
                let (package, reason) = (name.clone(), reason.clone());
                out.failed.push(FailedPackage { package, reason });
            } else {
                self.installed.insert(name.clone());
                out.installed.push(name.clone());
            }
        }
        out
    }
}

#[must_use]
pub fn fake_user(agent_id: &str) -> String {
    format!("agent-{}", agent_id.to_ascii_lowercase())
}

#[async_trait]
impl DesktopDriver for FakeDesktopDriver {
    async fn ready(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let delay = *self.ready_delay.lock().unwrap();
        tokio::time::sleep(delay).await;
        if self.failing.lock().unwrap().contains("ready") {
            return Err(DriverError::new("ready failed"));
        }
        let mut clock = self.clock.lock().unwrap();
        *clock.readies.entry(vm.id.clone()).or_default() += 1;
        Ok(())
    }

    async fn set_clock(&self, vm: &VmSpec, _now: SystemTime) -> Result<ClockOutcome, DriverError> {
        self.clock.lock().unwrap().record("set_clock", &vm.id);
        let delay = *self.set_clock_delay.lock().unwrap();
        tokio::time::sleep(delay).await;
        let failing = self.failing.lock().unwrap();
        if failing.contains("set_clock") {
            return Err(DriverError::new("set_clock failed"));
        }
        if failing.contains("set_clock_unsupported") {
            return Ok(ClockOutcome::Unsupported);
        }
        Ok(ClockOutcome::Answered { applied: true })
    }

    async fn post_restore(
        &self,
        vm: &VmSpec,
        _now: SystemTime,
    ) -> Result<PostRestoreOutcome, DriverError> {
        let identity = {
            let mut clock = self.clock.lock().unwrap();
            clock.record("post_restore", &vm.id);
            clock.identity.unwrap_or(GuestIdentity::Valid)
        };
        let delay = *self.set_clock_delay.lock().unwrap();
        tokio::time::sleep(delay).await;
        let failing = self.failing.lock().unwrap();
        if failing.contains("post_restore") {
            return Err(DriverError::new("post_restore failed"));
        }
        if failing.contains("post_restore_unsupported") {
            return Ok(PostRestoreOutcome::Unsupported);
        }
        Ok(PostRestoreOutcome::Answered {
            clock_applied: true,
            identity,
            relay_connections_reset: 0,
        })
    }

    async fn sync_filesystems(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let recorded = self.record(DesktopCall {
            op: "sync_filesystems",
            vm_id: vm.id.clone(),
            agent_id: String::new(),
            shared_enabled: false,
            display: 0,
            held_by_user: false,
        });
        let delay = *self.sync_delay.lock().unwrap();
        tokio::time::sleep(delay).await;
        recorded
    }

    fn forget(&self, vm_id: &str) {
        self.forgotten.lock().unwrap().push(vm_id.to_string());
    }

    async fn agent_input(
        &self,
        vm: &VmSpec,
        input: &AgentInput,
    ) -> Result<AgentOutput, InputError> {
        let delay = *self.input_delay.lock().unwrap();
        tokio::time::sleep(delay).await;
        self.record(DesktopCall {
            op: "agent_input",
            vm_id: vm.id.clone(),
            agent_id: input.agent_id.clone(),
            shared_enabled: false,
            display: input.display,
            held_by_user: false,
        })
        .map_err(InputError::Driver)?;
        let held = *self.held_by_user.lock().unwrap();
        let free = token_verify::input::is_control_free(&input.kind)
            || token_verify::input::is_home_read(&input.kind);
        if held && !free {
            return Err(InputError::HeldByUser);
        }
        if self.failing.lock().unwrap().contains("agent_input_answer") {
            let answer = DriverError::new("vm-daemon: desktop_failed");
            return Err(InputError::Failed(answer));
        }
        self.inputs.lock().unwrap().push(FakeInput {
            vm_id: vm.id.clone(),
            agent_id: input.agent_id.clone(),
            display: input.display,
            kind: input.kind.clone(),
            args: input.args.clone(),
            execution_token: input.execution_token.clone(),
            tool_ref: input.tool_ref.clone(),
            arguments: input.arguments.clone(),
        });
        let mut programs = self.programs.lock().unwrap();
        let running = programs.apply(&vm.id, &input.agent_id, &input.kind, &input.args);
        drop(programs);
        if let Some(o) = self.output_override.lock().unwrap().clone() {
            return Ok(o);
        }
        let (result, content_type) = match input.kind.as_str() {
            "exec" | "exec_root" => (FAKE_EXEC_RESULT, "application/json"),
            "install" => (FAKE_INSTALL_RESULT, "application/json"),
            "ui_tree" => (FAKE_UI_TREE_RESULT, "application/json"),
            "screenshot" => (FAKE_SCREENSHOT_RESULT, "image/png"),
            other => super::fake_programs::program_output(other, running).unwrap_or((&b""[..], "")),
        };
        Ok(AgentOutput {
            result: result.to_vec(),
            content_type: content_type.into(),
            ..Default::default()
        })
    }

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

    async fn open_stream(&self, vm: &VmSpec, agent_id: &str) -> Result<DesktopStream, DriverError> {
        self.record(DesktopCall {
            op: "open_stream",
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            shared_enabled: false,
            display: 0,
            held_by_user: false,
        })?;
        let (to_desktop, mut to_rx) = mpsc::channel::<ToDesktop>(STREAM_BUFFER);
        let (from_tx, from_desktop) = mpsc::channel(STREAM_BUFFER);
        let received = self.received.clone();
        tokio::spawn(async move {
            if from_tx.send(FAKE_RFB_BANNER.to_vec()).await.is_err() {
                return;
            }
            while let Some(item) = to_rx.recv().await {
                if let ToDesktop::Data(data) = item {
                    received.lock().unwrap().extend_from_slice(&data);
                }
            }
        });
        Ok(DesktopStream {
            to_desktop,
            from_desktop,
        })
    }
}
