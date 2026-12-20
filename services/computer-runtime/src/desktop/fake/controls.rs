use std::time::Duration;

use super::super::{AgentOutput, GuestIdentity};
use super::{ClockCall, DesktopCall, FakeDesktopDriver, FakeInput};
use crate::driver::DriverError;

impl FakeDesktopDriver {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn fail_on(&self, op: &'static str) {
        self.failing.lock().unwrap().insert(op);
    }

    pub fn succeed_on(&self, op: &'static str) {
        self.failing.lock().unwrap().remove(op);
    }

    #[must_use]
    pub fn calls(&self) -> Vec<DesktopCall> {
        self.calls.lock().unwrap().clone()
    }

    #[must_use]
    pub fn clock_calls(&self) -> Vec<ClockCall> {
        self.clock.lock().unwrap().calls.clone()
    }

    pub fn set_guest_identity(&self, identity: GuestIdentity) {
        self.clock.lock().unwrap().identity = Some(identity);
    }

    #[must_use]
    pub fn inputs(&self) -> Vec<FakeInput> {
        self.inputs.lock().unwrap().clone()
    }

    pub fn hold_for_user(&self, held: bool) {
        *self.held_by_user.lock().unwrap() = held;
    }

    pub fn set_input_delay(&self, delay: Duration) {
        *self.input_delay.lock().unwrap() = delay;
    }

    pub fn set_stop_programs_delay(&self, delay: Duration) {
        *self.stop_programs_delay.lock().unwrap() = delay;
    }

    pub fn set_output(&self, output: AgentOutput) {
        *self.output_override.lock().unwrap() = Some(output);
    }

    pub fn set_ready_delay(&self, delay: Duration) {
        *self.ready_delay.lock().unwrap() = delay;
    }

    pub fn set_clock_delay(&self, delay: Duration) {
        *self.set_clock_delay.lock().unwrap() = delay;
    }

    pub fn set_sync_delay(&self, delay: Duration) {
        *self.sync_delay.lock().unwrap() = delay;
    }

    pub fn run_program(&self, vm_id: &str, agent_id: &str, name: &str) {
        self.programs.lock().unwrap().start(vm_id, agent_id, name);
    }

    pub fn exit_programs(&self, agent_id: &str) {
        self.programs.lock().unwrap().end(None, agent_id);
    }

    #[must_use]
    pub fn running_programs(&self, agent_id: &str) -> Vec<String> {
        self.programs.lock().unwrap().names(agent_id)
    }

    #[must_use]
    pub fn forgotten(&self) -> Vec<String> {
        self.forgotten.lock().unwrap().clone()
    }

    #[must_use]
    pub fn received(&self) -> Vec<u8> {
        self.received.lock().unwrap().clone()
    }

    pub(super) fn record(&self, call: DesktopCall) -> Result<(), DriverError> {
        let op = call.op;
        self.calls.lock().unwrap().push(call);
        if self.failing.lock().unwrap().contains(op) {
            return Err(DriverError::new(format!("{op} failed")));
        }
        Ok(())
    }
}
