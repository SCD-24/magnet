use std::collections::BTreeSet;

use tonic::Status;

use crate::settings::shared_vm;
use crate::store::VmRow;

use super::Lifecycle;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedComputer {
    pub vm: Option<VmRow>,
    pub agents: BTreeSet<String>,
    pub programs_running: bool,
    pub root_agents: Vec<String>,
}

impl Lifecycle {
    pub async fn shared_computer(&self, user_id: &str) -> Result<SharedComputer, Status> {
        let mut view = SharedComputer {
            vm: None,
            agents: BTreeSet::new(),
            programs_running: false,
            root_agents: Vec::new(),
        };
        let Some(row) = self.store.get(&shared_vm(user_id)).await? else {
            return Ok(view);
        };
        view.agents = self.agents_on_vm(&row).await?;
        view.programs_running = self.programs_running(&row).await?;
        view.root_agents = self.settings.shared_root_agents(user_id).await?;
        view.vm = Some(row);
        Ok(view)
    }
}
