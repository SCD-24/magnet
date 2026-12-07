//! The fake daemon's package and program seams.

use std::collections::BTreeMap;
use std::time::Duration;

use async_trait::async_trait;

use super::super::{
    PackageCheck, PackageDriver, ProgramDriver, ProgramExit, ProgramLogMark, ProgramStarted,
    Reinstall, ReinstallError, ScratchAnswer,
};
use super::{DesktopCall, FakeDesktopDriver};
use crate::driver::{DriverError, VmSpec};
use crate::packages::DebEntry;

pub(super) mod debs;

#[async_trait]
impl ProgramDriver for FakeDesktopDriver {
    /// Fails while `fail_on("stop_programs")` holds.
    async fn stop_programs(&self, vm: &VmSpec, agent_id: &str) -> Result<(), DriverError> {
        let delay = *self.stop_programs_delay.lock().unwrap();
        tokio::time::sleep(delay).await;
        self.record(DesktopCall {
            op: "stop_programs",
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            shared_enabled: false,
            display: 0,
            held_by_user: false,
        })?;
        let mut programs = self.programs.lock().unwrap();
        programs.end(Some(&vm.id), agent_id);
        Ok(())
    }

    /// Fails while `fail_on("has_running_programs")` holds.
    async fn has_running_programs(&self, vm: &VmSpec, agent_id: &str) -> Result<bool, DriverError> {
        self.record(DesktopCall {
            op: "has_running_programs",
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            shared_enabled: false,
            display: 0,
            held_by_user: false,
        })?;
        Ok(self.programs.lock().unwrap().any(&vm.id, agent_id))
    }

    /// Fails while `fail_on("running_program_names")` holds; names in order.
    async fn running_program_names(
        &self,
        vm: &VmSpec,
        agent_id: &str,
    ) -> Result<Vec<String>, DriverError> {
        self.record(DesktopCall {
            op: "running_program_names",
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            shared_enabled: false,
            display: 0,
            held_by_user: false,
        })?;
        Ok(self.programs.lock().unwrap().names_on(&vm.id, agent_id))
    }

    /// Fails while `fail_on("program_log_marks")` holds; the marks [`FakeDesktopDriver::set_log_mark`]
    /// set, for the names asked.
    async fn program_log_marks(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        names: &[String],
    ) -> Result<BTreeMap<String, ProgramLogMark>, DriverError> {
        self.record(DesktopCall {
            op: "program_log_marks",
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            shared_enabled: false,
            display: 0,
            held_by_user: false,
        })?;
        Ok(self.log_marks.lock().unwrap().of(&vm.id, agent_id, names))
    }

    /// Not recorded in [`FakeDesktopDriver::calls`]; fails while `fail_on("exited_programs")`
    /// holds. Answers the exits [`FakeDesktopDriver::end_program`] made.
    async fn exited_programs(
        &self,
        vm: &VmSpec,
        agent_id: &str,
    ) -> Result<Vec<ProgramExit>, DriverError> {
        if self.failing.lock().unwrap().contains("exited_programs") {
            return Err(DriverError::new("exited_programs failed"));
        }
        Ok(self.replayed.lock().unwrap().exits(&vm.id, agent_id))
    }

    /// Fails while `fail_on("start_programs")` holds; starts every program not made to fail
    /// ([`FakeDesktopDriver::fail_program_start`]).
    async fn start_programs(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        programs: &[Vec<String>],
    ) -> Result<Vec<ProgramStarted>, DriverError> {
        self.record(DesktopCall {
            op: "start_programs",
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            shared_enabled: false,
            display: 0,
            held_by_user: false,
        })?;
        let mut replayed = self.replayed.lock().unwrap();
        let mut running = self.programs.lock().unwrap();
        let answers = programs.iter().map(|args| {
            let answer = replayed.start(&vm.id, agent_id, args);
            if answer.error.is_none() {
                running.start(&vm.id, agent_id, &answer.name);
            }
            answer
        });
        Ok(answers.collect())
    }

    /// Fails while `fail_on("clear_task_scratch")` holds; answers [`ScratchAnswer::Refused`] while
    /// `fail_on("scratch_refused")` holds. The task id is not recorded.
    async fn clear_task_scratch(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        _task_id: &str,
    ) -> Result<ScratchAnswer, DriverError> {
        self.record(DesktopCall {
            op: "clear_task_scratch",
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            shared_enabled: false,
            display: 0,
            held_by_user: false,
        })?;
        if self.failing.lock().unwrap().contains("scratch_refused") {
            return Ok(ScratchAnswer::Refused);
        }
        Ok(ScratchAnswer::Cleared)
    }
}

impl FakeDesktopDriver {
    /// Makes the log of program `name` of `agent_id` on `vm_id` read as `mark`; `None` for a log
    /// that is missing, a symlink or unreadable, which the daemon leaves out of its answer.
    pub fn set_log_mark(
        &self,
        vm_id: &str,
        agent_id: &str,
        name: &str,
        mark: Option<ProgramLogMark>,
    ) {
        let key = (vm_id.to_string(), agent_id.to_string(), name.to_string());
        self.log_marks.lock().unwrap().set(key, mark);
    }

    /// Ends program `name` of `agent_id` on `vm_id` with `exit_status` and systemd's `result`, as
    /// its own exit, a failure or a kill would.
    pub fn end_program(
        &self,
        vm_id: &str,
        agent_id: &str,
        name: &str,
        exit_status: i32,
        result: &str,
    ) {
        self.programs.lock().unwrap().stop(vm_id, agent_id, name);
        let exit = ProgramExit {
            name: name.to_owned(),
            exit_status,
            result: result.to_owned(),
        };
        self.replayed.lock().unwrap().end(vm_id, agent_id, exit);
    }

    /// Makes every later start of a recorded program `name` fail with `reason`.
    pub fn fail_program_start(&self, name: &str, reason: &str) {
        let mut replayed = self.replayed.lock().unwrap();
        replayed.failing.insert(name.to_owned(), reason.to_owned());
    }

    /// The arguments of every recorded program asked to start so far, in order.
    #[must_use]
    pub fn replayed_programs(&self) -> Vec<Vec<String>> {
        self.replayed.lock().unwrap().started.clone()
    }
}

#[async_trait]
impl PackageDriver for FakeDesktopDriver {
    /// Fails while `fail_on("check_packages")` holds.
    async fn check_packages(
        &self,
        _vm: &VmSpec,
        packages: &[String],
    ) -> Result<PackageCheck, DriverError> {
        let delay = self.packages.lock().unwrap().check_delay;
        tokio::time::sleep(delay).await;
        if self.failing.lock().unwrap().contains("check_packages") {
            return Err(DriverError::new("check_packages failed"));
        }
        let mut p = self.packages.lock().unwrap();
        p.checks.push(packages.to_vec());
        let (present, missing) = packages
            .iter()
            .cloned()
            .partition(|n| p.installed.contains(n));
        Ok(PackageCheck {
            present,
            missing,
            invalid: Vec::new(),
        })
    }

    /// Fails while `fail_on("reinstall_packages")` holds; installs every name not made to fail.
    async fn reinstall_packages(
        &self,
        _vm: &VmSpec,
        packages: &[String],
    ) -> Result<Reinstall, ReinstallError> {
        let delay = self.packages.lock().unwrap().reinstall_delay;
        tokio::time::sleep(delay).await;
        if self.failing.lock().unwrap().contains("reinstall_packages") {
            let e = DriverError::new("reinstall_packages failed");
            return Err(ReinstallError::Driver(e));
        }
        let mut p = self.packages.lock().unwrap();
        if p.busy > 0 {
            p.busy -= 1;
            return Err(ReinstallError::Busy);
        }
        self.debs
            .lock()
            .unwrap()
            .log("reinstall_packages", packages.to_vec());
        Ok(p.reinstall(packages))
    }

    /// Fails while `fail_on("reinstall_local_debs")` holds; shares the apt reinstalls' busy
    /// count, and answers each deb by its scripted outcome (installed by default).
    async fn reinstall_local_debs(
        &self,
        _vm: &VmSpec,
        debs: &[DebEntry],
    ) -> Result<Reinstall, ReinstallError> {
        if self
            .failing
            .lock()
            .unwrap()
            .contains("reinstall_local_debs")
        {
            let e = DriverError::new("reinstall_local_debs failed");
            return Err(ReinstallError::Driver(e));
        }
        let mut p = self.packages.lock().unwrap();
        if p.busy > 0 {
            p.busy -= 1;
            return Err(ReinstallError::Busy);
        }
        Ok(self.debs.lock().unwrap().reinstall(&mut p, debs))
    }
}

impl FakeDesktopDriver {
    /// Makes dpkg list `packages`, as if they were installed.
    pub fn set_installed(&self, packages: &[&str]) {
        let mut p = self.packages.lock().unwrap();
        p.installed.extend(packages.iter().map(|&n| n.to_owned()));
    }

    /// Makes every later reinstall fail to install `package`, reporting `reason`.
    pub fn fail_reinstall(&self, package: &str, reason: &str) {
        let mut p = self.packages.lock().unwrap();
        p.failing.insert(package.to_owned(), reason.to_owned());
    }

    /// Makes the next `times` reinstalls answer [`ReinstallError::Busy`] without running.
    pub fn busy_reinstalls(&self, times: usize) {
        self.packages.lock().unwrap().busy = times;
    }

    /// Makes every later package check take `delay` before it answers.
    pub fn set_check_delay(&self, delay: Duration) {
        self.packages.lock().unwrap().check_delay = delay;
    }

    /// Makes every later apt reinstall take `delay` before it acts.
    pub fn set_reinstall_delay(&self, delay: Duration) {
        self.packages.lock().unwrap().reinstall_delay = delay;
    }

    /// The names of every package check so far, in order.
    #[must_use]
    pub fn package_checks(&self) -> Vec<Vec<String>> {
        self.packages.lock().unwrap().checks.clone()
    }

    /// The names of every reinstall that ran so far, in order.
    #[must_use]
    pub fn reinstalls(&self) -> Vec<Vec<String>> {
        self.packages.lock().unwrap().reinstalls.clone()
    }
}
