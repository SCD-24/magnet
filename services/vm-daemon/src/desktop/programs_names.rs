//! What the Computer Runtime asks of an agent's programs without an action token: the names of the
//! running ones and how the ended ones ended, for `ListAgentPrograms`, and the start of the
//! programs it recorded before a cold boot, for `StartAgentPrograms`.

use super::input::validate_agent;
use super::programs::{parse_start, Program, State};
use super::DesktopManager;
use crate::error::DesktopError;
use crate::host::Cmd;

const RESULT_KEY: &str = "Result=";
const STATUS_KEY: &str = "ExecMainStatus=";

/// How one of an agent's programs ended, as systemd records it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramExit {
    /// The program's name.
    pub name: String,
    /// `ExecMainStatus`: the exit status, or the signal number when it was killed.
    pub exit_status: i32,
    /// `Result`: `success`, or why the unit failed.
    pub result: String,
}

/// The `Result` and `ExecMainStatus` of `systemctl show` output; `None` when either is missing.
fn parse_show(stdout: &str) -> Option<(String, i32)> {
    let value = |key: &str| stdout.lines().find_map(|l| l.strip_prefix(key));
    let status = value(STATUS_KEY)?.trim().parse().ok()?;
    Some((value(RESULT_KEY)?.trim().to_string(), status))
}

/// Why a start was refused, for the runtime: the message of a refusal, never a command line.
fn start_error(e: &DesktopError) -> String {
    match e {
        DesktopError::InvalidArgument(m) | DesktopError::Policy(m) => m.clone(),
        other => {
            tracing::warn!(error = %other, "recorded program not started");
            "start_failed".into()
        }
    }
}

impl DesktopManager {
    /// The names of the agent's programs in state running; an exited or failed one is left out.
    /// Needs no desktop, since a program outlives one.
    ///
    /// # Errors
    /// On an invalid agent, or when the units cannot be listed.
    pub async fn running_program_names(&self, agent_id: &str) -> Result<Vec<String>, DesktopError> {
        let id = validate_agent(agent_id)?;
        let loaded = self.loaded_programs(&id).await?;
        Ok(loaded
            .into_iter()
            .filter(|p| p.state == State::Running)
            .map(|p| p.name)
            .collect())
    }

    /// How each of the agent's loaded programs that no longer runs ended. A unit whose status
    /// cannot be read is left out, so it is never taken for a clean exit.
    ///
    /// # Errors
    /// On an invalid agent, or when the units cannot be listed.
    pub async fn exited_programs(&self, agent_id: &str) -> Result<Vec<ProgramExit>, DesktopError> {
        let id = validate_agent(agent_id)?;
        let loaded = self.loaded_programs(&id).await?;
        let mut exits = Vec::new();
        for program in loaded.iter().filter(|p| p.state != State::Running) {
            if let Some(exit) = self.exit_of(program).await? {
                exits.push(exit);
            }
        }
        Ok(exits)
    }

    async fn exit_of(&self, program: &Program) -> Result<Option<ProgramExit>, DesktopError> {
        let props = ["--property=Result", "--property=ExecMainStatus"];
        let args = ["show", props[0], props[1], program.unit.as_str()];
        let out = self.host.run(&Cmd::new("systemctl", args)).await?;
        let read = out.ok().then(|| parse_show(&out.stdout)).flatten();
        Ok(read.map(|(result, exit_status)| ProgramExit {
            name: program.name.clone(),
            exit_status,
            result,
        }))
    }

    /// Starts each of `programs`, the `start_program` input arguments of one program each, through
    /// the same validation and start as `start_program`. Each gets its own result, in order: its
    /// name and why it did not start.
    ///
    /// # Errors
    /// On an invalid agent only.
    pub async fn start_agent_programs(
        &self,
        agent_id: &str,
        programs: &[Vec<String>],
    ) -> Result<Vec<(String, Result<(), String>)>, DesktopError> {
        let id = validate_agent(agent_id)?;
        let mut results = Vec::with_capacity(programs.len());
        for args in programs {
            let name = args.first().cloned().unwrap_or_default();
            let started = match parse_start(args) {
                Ok(program) => self.start_program(&id, &program).await.map(|_| ()),
                Err(e) => Err(e),
            };
            results.push((name, started.map_err(|e| start_error(&e))));
        }
        Ok(results)
    }
}
