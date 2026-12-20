use super::fail::{backend, Fail};
use super::{FileActions, PATH_OUTSIDE};
use crate::shared::Caller;

impl FileActions {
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
