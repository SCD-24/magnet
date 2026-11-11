//! `GetSharedComputer`: the user's shared VM, named by the user alone, read from the store
//! without waking, starting or creating it.

use std::collections::BTreeSet;

use tonic::Status;

use crate::settings::shared_vm;
use crate::store::VmRow;

use super::Lifecycle;

/// The user's shared VM and the agents that use it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedComputer {
    /// The VM row; the other fields are empty when it is `None` (the user has no shared VM).
    pub vm: Option<VmRow>,
    /// Every agent on the VM: its desktops and its program owners.
    pub agents: BTreeSet<String>,
    /// Whether programs run on the VM, for any agent; true when the daemon cannot say.
    pub programs_running: bool,
    /// The user's agents placed on the shared VM whose settings enable root, in id order,
    /// whether or not they are on it yet.
    pub root_agents: Vec<String>,
}

impl Lifecycle {
    /// The user's shared VM with its agents, its programs and the shared agents with root. A
    /// plain read: it never changes the VM's state. Asking about programs dials the daemon of a
    /// RUNNING VM only, as [`Self::settings_view`] does, and may drop an idle owner row.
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
