//! What the fake desktop answers to the background-program inputs, in the VM daemon's formats
//! (`services/vm-daemon/src/desktop/programs.rs`), and which of its programs run.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use super::{ProgramExit, ProgramLogMark, ProgramStarted};

/// What the fake desktop answers to a `start_program` input.
pub const FAKE_PROGRAM_RESULT: &[u8] =
    br#"{"name":"web","running":true,"log":"/home/agent/.programs/web.log","ports":"41000-48999"}"#;
/// What the fake desktop answers to a `run_job` input.
pub const FAKE_JOB_RESULT: &[u8] = br#"{"name":"web","running":true,"job":true,"minutes":30}"#;
/// What the fake desktop answers to a `stop_program` input.
pub const FAKE_PROGRAM_STOP_RESULT: &[u8] = br#"{"name":"web","running":false}"#;
/// What the fake desktop answers to a `list_programs` input: nothing runs, as after a cold boot.
pub const FAKE_PROGRAM_LIST_RESULT: &[u8] = br#"{"programs":[]}"#;
/// What the fake desktop answers to a `program_logs` input.
pub const FAKE_PROGRAM_LOGS_RESULT: &[u8] =
    br#"{"name":"web","lines":["fake-log"],"truncated":false}"#;
/// What the fake desktop answers to a `keep_program_awake` of a program it runs.
pub const FAKE_KEEP_AWAKE_RUNNING_RESULT: &[u8] = br#"{"name":"web","running":true}"#;
/// What the fake desktop answers to a `keep_program_awake` of a program it does not run.
pub const FAKE_KEEP_AWAKE_ENDED_RESULT: &[u8] = br#"{"name":"web","running":false}"#;

const KEEP_PROGRAM_AWAKE_KIND: &str = "keep_program_awake";

/// The programs the fake desktops run, as (VM, agent, name).
#[derive(Debug, Default)]
pub(super) struct RunningPrograms(BTreeSet<(String, String, String)>);

impl RunningPrograms {
    /// Starts or stops the program an accepted input of `kind` names; true when that program
    /// runs once the input is applied.
    pub(super) fn apply(
        &mut self,
        vm_id: &str,
        agent_id: &str,
        kind: &str,
        args: &[String],
    ) -> bool {
        let Some(name) = args.first() else {
            return false;
        };
        match kind {
            "start_program" | "run_job" => self.start(vm_id, agent_id, name),
            "stop_program" => {
                self.0
                    .remove(&(vm_id.to_string(), agent_id.to_string(), name.clone()));
            }
            _ => {}
        }
        self.0
            .contains(&(vm_id.to_string(), agent_id.to_string(), name.clone()))
    }

    /// Ends program `name` of `agent_id` on `vm_id`.
    pub(super) fn stop(&mut self, vm_id: &str, agent_id: &str, name: &str) {
        self.0
            .remove(&(vm_id.to_string(), agent_id.to_string(), name.to_string()));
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

    /// The names of `agent_id`'s programs on `vm_id`, in order.
    pub(super) fn names_on(&self, vm_id: &str, agent_id: &str) -> Vec<String> {
        let mine = self
            .0
            .iter()
            .filter(|(vm, agent, _)| vm == vm_id && agent == agent_id);
        mine.map(|(_, _, name)| name.clone()).collect()
    }
}

/// The log marks the fake daemon reports, as (VM, agent, name). A program with no entry has no
/// readable regular log, as a missing log or a symlink has.
#[derive(Debug, Default)]
pub(super) struct LogMarks(BTreeMap<(String, String, String), ProgramLogMark>);

impl LogMarks {
    pub(super) fn set(&mut self, key: (String, String, String), mark: Option<ProgramLogMark>) {
        match mark {
            Some(mark) => self.0.insert(key, mark),
            None => self.0.remove(&key),
        };
    }

    /// The marks of `names` of `agent_id` on `vm_id` that have one.
    pub(super) fn of(
        &self,
        vm_id: &str,
        agent_id: &str,
        names: &[String],
    ) -> BTreeMap<String, ProgramLogMark> {
        let key = |n: &String| (vm_id.to_string(), agent_id.to_string(), n.clone());
        let marked = names
            .iter()
            .filter_map(|n| Some((n.clone(), *self.0.get(&key(n))?)));
        marked.collect()
    }
}

/// The fake daemon's side of `StartAgentPrograms` and of the exits `ListAgentPrograms` reports.
#[derive(Debug, Default)]
pub(super) struct ReplayedPrograms {
    /// The arguments of every program asked to start, in order.
    pub(super) started: Vec<Vec<String>>,
    /// Names whose start fails, with the reason.
    pub(super) failing: HashMap<String, String>,
    /// How ended programs ended, by (VM, agent, name).
    exits: BTreeMap<(String, String, String), ProgramExit>,
}

impl ReplayedPrograms {
    /// Records that `name` of `agent_id` on `vm_id` ended with `exit_status` and `result`.
    pub(super) fn end(&mut self, vm_id: &str, agent_id: &str, exit: ProgramExit) {
        let key = (vm_id.to_string(), agent_id.to_string(), exit.name.clone());
        self.exits.insert(key, exit);
    }

    /// The exits of `agent_id`'s programs on `vm_id`, in name order.
    pub(super) fn exits(&self, vm_id: &str, agent_id: &str) -> Vec<ProgramExit> {
        let mine = self.exits.iter();
        let mine = mine.filter(|((vm, agent, _), _)| vm == vm_id && agent == agent_id);
        mine.map(|(_, exit)| exit.clone()).collect()
    }

    /// Answers the start of `args`, recording it; a started program has no exit any more.
    pub(super) fn start(&mut self, vm_id: &str, agent_id: &str, args: &[String]) -> ProgramStarted {
        self.started.push(args.to_vec());
        let name = args.first().cloned().unwrap_or_default();
        let key = (vm_id.to_string(), agent_id.to_string(), name.clone());
        let error = self.failing.get(&name).cloned();
        if error.is_none() {
            self.exits.remove(&key);
        }
        ProgramStarted { name, error }
    }
}

/// The fake answer and content type to a program input of `kind`; `None` for any other kind. A
/// `keep_program_awake` is answered by `running`, what [`RunningPrograms::apply`] returned.
pub(super) fn program_output(kind: &str, running: bool) -> Option<(&'static [u8], &'static str)> {
    let result = match kind {
        "start_program" => FAKE_PROGRAM_RESULT,
        "run_job" => FAKE_JOB_RESULT,
        "stop_program" => FAKE_PROGRAM_STOP_RESULT,
        "list_programs" => FAKE_PROGRAM_LIST_RESULT,
        "program_logs" => FAKE_PROGRAM_LOGS_RESULT,
        KEEP_PROGRAM_AWAKE_KIND if running => FAKE_KEEP_AWAKE_RUNNING_RESULT,
        KEEP_PROGRAM_AWAKE_KIND => FAKE_KEEP_AWAKE_ENDED_RESULT,
        _ => return None,
    };
    Some((result, "application/json"))
}
