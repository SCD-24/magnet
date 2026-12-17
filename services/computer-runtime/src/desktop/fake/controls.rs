use std::time::Duration;

use super::super::{AgentOutput, GuestIdentity};
use super::{ClockCall, DesktopCall, FakeDesktopDriver, FakeInput};
use crate::driver::DriverError;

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

    /// Every `set_clock` and `post_restore` call so far, in order; these are not in
    /// [`FakeDesktopDriver::calls`].
    #[must_use]
    pub fn clock_calls(&self) -> Vec<ClockCall> {
        self.clock.lock().unwrap().calls.clone()
    }

    /// Makes every later `post_restore` report the guest's leaf as `identity`.
    pub fn set_guest_identity(&self, identity: GuestIdentity) {
        self.clock.lock().unwrap().identity = Some(identity);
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

    pub(super) fn record(&self, call: DesktopCall) -> Result<(), DriverError> {
        let op = call.op;
        self.calls.lock().unwrap().push(call);
        if self.failing.lock().unwrap().contains(op) {
            return Err(DriverError::new(format!("{op} failed")));
        }
        Ok(())
    }
}
