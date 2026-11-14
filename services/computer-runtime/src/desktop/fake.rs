//! `FakeDesktopDriver`: the in-memory test double of the VM daemon's desktops.

// Test double: its mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use async_trait::async_trait;
use tokio::sync::mpsc;

use super::{
    AgentInput, AgentOutput, ClockOutcome, DesktopDriver, DesktopHandle, DesktopSpec,
    DesktopStream, InputError, Reinstall, ToDesktop, FAKE_RFB_BANNER, STREAM_BUFFER,
};
use crate::driver::{DriverError, VmSpec};
use crate::packages::FailedPackage;
mod flush;
mod seams;

/// What the fake desktop answers to an `exec` input.
pub const FAKE_EXEC_RESULT: &[u8] = br#"{"exit_code":0,"stdout":"fake-exec","stderr":""}"#;
/// What the fake desktop answers to an `install` input.
pub const FAKE_INSTALL_RESULT: &[u8] = br#"{"installed":[],"exit_code":0,"output_tail":""}"#;
/// What the fake desktop answers to a `ui_tree` input.
pub const FAKE_UI_TREE_RESULT: &[u8] = br#"{"role":"desktop","children":[]}"#;
/// What the fake desktop answers to a `screenshot` input: a PNG signature.
pub const FAKE_SCREENSHOT_RESULT: &[u8] = b"\x89PNG\r\n\x1a\nfake";

/// One recorded desktop driver call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopCall {
    /// `ensure`, `stop`, `set_control`, `agent_input`, `open_stream` or `sync_filesystems`.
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

/// One recorded `set_clock` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClockCall {
    /// The VM whose clock was set.
    pub vm_id: String,
    /// How many times that VM's daemon had answered `ready` when its clock was set.
    pub readies: usize,
}

/// The fake daemon's clock: how often each VM answered `ready`, and every `set_clock`.
#[derive(Debug, Default)]
struct FakeClock {
    readies: HashMap<String, usize>,
    calls: Vec<ClockCall>,
}

/// A desktop driver that records calls and can be told to fail.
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
    flush: Mutex<flush::FakeFlush>,
    forgotten: Mutex<Vec<String>>,
    clock: Mutex<FakeClock>,
}

/// The fake daemon's packages: what dpkg lists, how reinstalls answer, and what was asked.
#[derive(Debug, Default)]
struct FakePackages {
    /// Names dpkg lists; empty at first, so every checked name is missing.
    installed: HashSet<String>,
    /// Names a reinstall fails to install, with the reason it reports.
    failing: HashMap<String, String>,
    /// How many more reinstalls answer [`ReinstallError::Busy`].
    busy: usize,
    check_delay: Duration,
    reinstall_delay: Duration,
    checks: Vec<Vec<String>>,
    reinstalls: Vec<Vec<String>>,
}

/// One input the fake desktop was given.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FakeInput {
    /// The VM the input was for.
    pub vm_id: String,
    /// The agent whose desktop got it.
    pub agent_id: String,
    /// The desktop's display number.
    pub display: i32,
    /// `move`, `click`, `scroll`, `type`, `key`, `exec`, `exec_root`, `install`, `ui_tree` or
    /// `screenshot`.
    pub kind: String,
    /// The kind's arguments.
    pub args: Vec<String>,
    /// The action token it came with.
    pub execution_token: String,
    /// The tool reference it came with.
    pub tool_ref: String,
    /// The argument bytes it came with.
    pub arguments: Vec<u8>,
}

impl FakePackages {
    /// Installs every name of `packages` not made to fail, recording the call.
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

    /// Every `set_clock` call so far, in order; these are not in [`FakeDesktopDriver::calls`].
    #[must_use]
    pub fn clock_calls(&self) -> Vec<ClockCall> {
        self.clock.lock().unwrap().calls.clone()
    }

    /// Every input the fake desktop carried out, in order.
    #[must_use]
    pub fn inputs(&self) -> Vec<FakeInput> {
        self.inputs.lock().unwrap().clone()
    }

    /// Makes the fake daemon refuse agent input (as while the user holds the lock) or not.
    pub fn hold_for_user(&self, held: bool) {
        *self.held_by_user.lock().unwrap() = held;
    }

    /// Makes every later `agent_input` take `delay` before it acts.
    pub fn set_input_delay(&self, delay: Duration) {
        *self.input_delay.lock().unwrap() = delay;
    }

    /// Makes every later `stop_programs` take `delay` before it acts.
    pub fn set_stop_programs_delay(&self, delay: Duration) {
        *self.stop_programs_delay.lock().unwrap() = delay;
    }

    /// Makes every later `agent_input` answer with `output` whatever its kind.
    pub fn set_output(&self, output: AgentOutput) {
        *self.output_override.lock().unwrap() = Some(output);
    }

    /// Makes every later `ready` take `delay` before it answers.
    pub fn set_ready_delay(&self, delay: Duration) {
        *self.ready_delay.lock().unwrap() = delay;
    }

    /// Makes every later `set_clock` take `delay` before it answers (after it is recorded).
    pub fn set_clock_delay(&self, delay: Duration) {
        *self.set_clock_delay.lock().unwrap() = delay;
    }

    /// Makes every later `sync_filesystems` take `delay` before it answers (after it is recorded).
    pub fn set_sync_delay(&self, delay: Duration) {
        *self.sync_delay.lock().unwrap() = delay;
    }

    /// Makes `name` a running program of `agent_id` on `vm_id`, as a start the runtime never heard
    /// the end of would.
    pub fn run_program(&self, vm_id: &str, agent_id: &str, name: &str) {
        self.programs.lock().unwrap().start(vm_id, agent_id, name);
    }

    /// Ends every program of `agent_id`, as a crash or its own exit would.
    pub fn exit_programs(&self, agent_id: &str) {
        self.programs.lock().unwrap().end(None, agent_id);
    }

    /// The names of the running programs of `agent_id`.
    #[must_use]
    pub fn running_programs(&self, agent_id: &str) -> Vec<String> {
        self.programs.lock().unwrap().names(agent_id)
    }

    /// The VM id of every `forget` so far, in order.
    #[must_use]
    pub fn forgotten(&self) -> Vec<String> {
        self.forgotten.lock().unwrap().clone()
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
            return Err(DriverError::new(format!("{op} failed")));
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
    /// Not recorded in [`FakeDesktopDriver::calls`]; fails while `fail_on("ready")` holds. An
    /// answer counts toward [`ClockCall::readies`].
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

    /// Recorded in [`FakeDesktopDriver::clock_calls`], not in [`FakeDesktopDriver::calls`];
    /// fails while `fail_on("set_clock")` holds, and answers as a daemon without `SetClock`
    /// while `fail_on("set_clock_unsupported")` holds.
    async fn set_clock(&self, vm: &VmSpec, _now: SystemTime) -> Result<ClockOutcome, DriverError> {
        {
            let mut clock = self.clock.lock().unwrap();
            let readies = clock.readies.get(&vm.id).copied().unwrap_or_default();
            let vm_id = vm.id.clone();
            clock.calls.push(ClockCall { vm_id, readies });
        }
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

    /// Recorded in [`FakeDesktopDriver::calls`] (no agent), then answers after the
    /// [`FakeDesktopDriver::set_sync_delay`]; fails while `fail_on("sync_filesystems")` holds.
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

    /// Recorded in [`FakeDesktopDriver::forgotten`], not in [`FakeDesktopDriver::calls`].
    fn forget(&self, vm_id: &str) {
        self.forgotten.lock().unwrap().push(vm_id.to_string());
    }

    /// While `fail_on("agent_input")` holds, fails as if the daemon gave no answer; while
    /// `fail_on("agent_input_answer")` holds, the daemon answers that the input failed.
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
        // As the daemon: the control-free kinds skip the hold, and any display will do for them.
        let held = *self.held_by_user.lock().unwrap();
        if held && !token_verify::input::is_control_free(&input.kind) {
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

    /// The fake desktop sends [`FAKE_RFB_BANNER`] and records every byte it is given; it
    /// ignores control tokens.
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
