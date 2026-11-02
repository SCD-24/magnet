//! Whether an agent may address the user's whole shared root (a `/`-prefixed `read` or `list`).

use super::fail::{backend, Fail};
use super::{FileActions, PATH_OUTSIDE};
use crate::shared::Caller;

impl FileActions {
    /// Gates a path that addresses the shared root (`shared`); other paths pass untouched and
    /// read nothing. The agent's computer settings are read live, as the VM shared-file RPCs do:
    /// a shared VM always has the folder, an isolated one only while `shared_enabled` is on.
    /// Otherwise the agent is confined to its own folder, so the expected failure is
    /// [`PATH_OUTSIDE`].
    pub(super) async fn guard_root(&self, caller: &Caller, shared: bool) -> Result<(), Fail> {
        if !shared {
            return Ok(());
        }
        let s = self
            .settings
            .get(&caller.user_id, &caller.agent_id)
            .await
            .map_err(|e| backend(e.to_string()))?;
        if s.isolated && !s.shared_enabled {
            return Err(PATH_OUTSIDE.into());
        }
        Ok(())
    }
}
