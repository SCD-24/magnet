//! The names of an agent's running programs, for `ListAgentPrograms`.

use super::input::validate_agent;
use super::programs::State;
use super::DesktopManager;
use crate::error::DesktopError;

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
}
