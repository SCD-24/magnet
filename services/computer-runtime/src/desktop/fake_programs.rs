use std::collections::{BTreeMap, BTreeSet, HashMap};

use super::{ProgramExit, ProgramLogMark, ProgramStarted};

pub const FAKE_PROGRAM_RESULT: &[u8] =
    br#"{"name":"web","running":true,"log":"/home/agent/.programs/web.log","ports":"41000-48999"}"#;
pub const FAKE_JOB_RESULT: &[u8] = br#"{"name":"web","running":true,"job":true,"minutes":30}"#;
pub const FAKE_PROGRAM_STOP_RESULT: &[u8] = br#"{"name":"web","running":false}"#;
pub const FAKE_PROGRAM_LIST_RESULT: &[u8] = br#"{"programs":[]}"#;
pub const FAKE_PROGRAM_LOGS_RESULT: &[u8] =
    br#"{"name":"web","lines":["fake-log"],"truncated":false}"#;
pub const FAKE_KEEP_AWAKE_RUNNING_RESULT: &[u8] = br#"{"name":"web","running":true}"#;
pub const FAKE_KEEP_AWAKE_ENDED_RESULT: &[u8] = br#"{"name":"web","running":false}"#;

const KEEP_PROGRAM_AWAKE_KIND: &str = "keep_program_awake";

#[derive(Debug, Default)]
pub(super) struct RunningPrograms(BTreeSet<(String, String, String)>);

impl RunningPrograms {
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

    pub(super) fn stop(&mut self, vm_id: &str, agent_id: &str, name: &str) {
        self.0
            .remove(&(vm_id.to_string(), agent_id.to_string(), name.to_string()));
    }

    pub(super) fn start(&mut self, vm_id: &str, agent_id: &str, name: &str) {
        self.0
            .insert((vm_id.to_string(), agent_id.to_string(), name.to_string()));
    }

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

    pub(super) fn names_on(&self, vm_id: &str, agent_id: &str) -> Vec<String> {
        let mine = self
            .0
            .iter()
            .filter(|(vm, agent, _)| vm == vm_id && agent == agent_id);
        mine.map(|(_, _, name)| name.clone()).collect()
    }
}

#[derive(Debug, Default)]
pub(super) struct LogMarks(BTreeMap<(String, String, String), ProgramLogMark>);

impl LogMarks {
    pub(super) fn set(&mut self, key: (String, String, String), mark: Option<ProgramLogMark>) {
        match mark {
            Some(mark) => self.0.insert(key, mark),
            None => self.0.remove(&key),
        };
    }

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

#[derive(Debug, Default)]
pub(super) struct ReplayedPrograms {
    pub(super) started: Vec<Vec<String>>,
    pub(super) failing: HashMap<String, String>,
    exits: BTreeMap<(String, String, String), ProgramExit>,
}

impl ReplayedPrograms {
    pub(super) fn end(&mut self, vm_id: &str, agent_id: &str, exit: ProgramExit) {
        let key = (vm_id.to_string(), agent_id.to_string(), exit.name.clone());
        self.exits.insert(key, exit);
    }

    pub(super) fn exits(&self, vm_id: &str, agent_id: &str) -> Vec<ProgramExit> {
        let mine = self.exits.iter();
        let mine = mine.filter(|((vm, agent, _), _)| vm == vm_id && agent == agent_id);
        mine.map(|(_, exit)| exit.clone()).collect()
    }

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
