use serde_json::{json, Value};

use super::fail::Fail;
use super::parse::{scope_write, shown};
use super::{FileActions, PATH_OUTSIDE};
use crate::shared::{check_write, Caller, ObjectStore, SharedError};

pub(super) fn scope_refused(agent_id: &str) -> Value {
    let message = format!(
        "agents may write only in their own folder agents/{agent_id}/ (a path without a leading \
         /) and in /rooms/<room_id>/ of a room they are a member of"
    );
    json!({ "error": PATH_OUTSIDE, "message": message })
}

impl FileActions {
    pub(super) async fn guard_write(
        &self,
        caller: &Caller,
        path: &str,
    ) -> Result<Option<(String, bool)>, Fail> {
        let (full, shared) = scope_write(&caller.agent_id, path)?;
        let user = caller.user_id.as_str();
        match check_write(self.files.as_ref(), user, &caller.agent_id, &full).await {
            Ok(()) => {}
            Err(SharedError::OutsideAgentFolder) => return Ok(None),
            Err(e) => return Err(Fail::Backend(e)),
        }
        self.guard_root(caller, shared).await?;
        Ok(Some((full, shared)))
    }

    pub(super) async fn write_action(
        &self,
        objects: &dyn ObjectStore,
        caller: &Caller,
        path: &str,
        content: &str,
        expected_version: Option<i32>,
    ) -> Result<Value, Fail> {
        let Some(target) = self.guard_write(caller, path).await? else {
            return Ok(scope_refused(&caller.agent_id));
        };
        let (full, shared) = (target.0.as_str(), target.1);
        self.write(objects, caller, (full, shared), content, expected_version)
            .await
    }

    pub(super) async fn delete_action(
        &self,
        objects: &dyn ObjectStore,
        caller: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<Value, Fail> {
        let Some((full, shared)) = self.guard_write(caller, path).await? else {
            return Ok(scope_refused(&caller.agent_id));
        };
        let removed = self
            .files
            .remove(caller, &full, expected_version)
            .await
            .map_err(super::fail::persisted)?;
        if let Some(key) = &removed.discard {
            self.discard(objects, key).await;
        }
        let path = shown(&caller.agent_id, shared, &removed.file.path);
        Ok(json!({ "path": path, "deleted": true }))
    }
}
