//! What the fake desktop answers to the background-program inputs, in the VM daemon's formats
//! (`services/vm-daemon/src/desktop/programs.rs`), and which of its programs run.

use std::collections::BTreeSet;

/// What the fake desktop answers to a `start_program` input.
pub const FAKE_PROGRAM_RESULT: &[u8] =
    br#"{"name":"web","running":true,"log":"/home/agent/.programs/web.log","ports":"41000-48999"}"#;
/// What the fake desktop answers to a `stop_program` input.
pub const FAKE_PROGRAM_STOP_RESULT: &[u8] = br#"{"name":"web","running":false}"#;
/// What the fake desktop answers to a `list_programs` input: nothing runs, as after a cold boot.
pub const FAKE_PROGRAM_LIST_RESULT: &[u8] = br#"{"programs":[]}"#;
/// What the fake desktop answers to a `program_logs` input.
pub const FAKE_PROGRAM_LOGS_RESULT: &[u8] =
    br#"{"name":"web","lines":["fake-log"],"truncated":false}"#;

/// The programs the fake desktops run, as (VM, agent, name).
#[derive(Debug, Default)]
pub(super) struct RunningPrograms(BTreeSet<(String, String, String)>);

impl RunningPrograms {
    /// Starts or stops the program an accepted input of `kind` names.
    pub(super) fn apply(&mut self, vm_id: &str, agent_id: &str, kind: &str, args: &[String]) {
        let Some(name) = args.first() else { return };
        match kind {
            "start_program" => self.start(vm_id, agent_id, name),
            "stop_program" => {
                self.0
                    .remove(&(vm_id.to_string(), agent_id.to_string(), name.clone()));
            }
            _ => {}
        }
    }

    pub(super) fn start(&mut self, vm_id: &str, agent_id: &str, name: &str) {
        self.0
            .insert((vm_id.to_string(), agent_id.to_string(), name.to_string()));
    }

    /// Ends every program of `agent_id`, on `vm_id` alone when it is given.
    pub(super) fn end(&mut self, vm_id: Option<&str>, agent_id: &str) {
        self.0
            .retain(|(vm, agent, _)| agent != agent_id || vm_id.is_some_and(|v| v != vm));
    }

    pub(super) fn any(&self, vm_id: &str, agent_id: &str) -> bool {
        let mut all = self.0.iter();
        all.any(|(vm, agent, _)| vm == vm_id && agent == agent_id)
    }

    pub(super) fn names(&self, agent_id: &str) -> Vec<String> {
        let mine = self.0.iter().filter(|(_, agent, _)| agent == agent_id);
        mine.map(|(_, _, name)| name.clone()).collect()
    }
}

/// The fake answer and content type to a program input of `kind`; `None` for any other kind.
pub(super) fn program_output(kind: &str) -> Option<(&'static [u8], &'static str)> {
    let result = match kind {
        "start_program" => FAKE_PROGRAM_RESULT,
        "stop_program" => FAKE_PROGRAM_STOP_RESULT,
        "list_programs" => FAKE_PROGRAM_LIST_RESULT,
        "program_logs" => FAKE_PROGRAM_LOGS_RESULT,
        _ => return None,
    };
    Some((result, "application/json"))
}
