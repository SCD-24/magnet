//! Where `write`, `edit` and `delete` may change files: the agents' write scope
//! ([`check_write`]), the same rule the VM sync RPCs apply. The agent's own folder, and
//! `/rooms/<room_id>/` of a room it is a current member of; a refusal by that rule answers
//! [`PATH_OUTSIDE`] with a message naming the allowed folders.

use serde_json::{json, Value};

use super::fail::Fail;
use super::parse::{scope_write, shown};
use super::{FileActions, PATH_OUTSIDE};
use crate::shared::{check_write, Caller, ObjectStore, SharedError};

/// The result of a write, edit or delete that the write scope refuses.
pub(super) fn scope_refused(agent_id: &str) -> Value {
    let message = format!(
        "agents may write only in their own folder agents/{agent_id}/ (a path without a leading \
         /) and in /rooms/<room_id>/ of a room they are a member of"
    );
    json!({ "error": PATH_OUTSIDE, "message": message })
}

impl FileActions {
    /// The stored path of a write, edit or delete of `path` and whether it is a shared-root
    /// path; `None` when the write scope refuses it. A malformed path, one that leaves its
    /// folder or names `uploads/` fails with [`PATH_OUTSIDE`] as before; a room path also
    /// needs the live shared-files gate ([`Self::guard_root`]). A membership lookup that fails
    /// fails the call (nothing written, the claim released).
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

    /// `files@1:write` of `content` at `path`.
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

    /// `files@1:delete` of `path`.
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
