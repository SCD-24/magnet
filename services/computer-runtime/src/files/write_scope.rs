use serde_json::{json, Value};

use super::fail::Fail;
use super::parse::{folder_of, scope_write, shown};
use super::{FileActions, FileMove, FOLDER_DELETE_CAP, PATH_OUTSIDE};
use crate::shared::{check_write, write_target, Caller, ObjectStore, SharedError, WriteTarget};

pub(super) const SHARED_PREFIX_HINT: &str =
    "paths in the files tool are already relative to /shared; omit the leading /shared prefix \
     (use 'notes.md' for your own folder or '/rooms/<room_id>/notes.md' for a room)";

pub(super) fn has_shared_prefix(path: &str) -> bool {
    path == "/shared" || path.starts_with("/shared/")
}

pub(super) fn scope_refused_for(agent_id: &str, path: &str) -> Value {
    let base = format!(
        "agents may write only in their own folder agents/{agent_id}/ (a path without a leading \
         /) and in /rooms/<room_id>/ of a room they are a member of"
    );
    let message = if has_shared_prefix(path) {
        format!("{base}; {SHARED_PREFIX_HINT}")
    } else {
        base
    };
    json!({ "error": PATH_OUTSIDE, "message": message })
}

fn folder_prefix_of(agent_id: &str, full_leaf: &str) -> Option<String> {
    let stem = full_leaf.strip_suffix("/_")?;
    match write_target(agent_id, full_leaf) {
        WriteTarget::Own => {
            let sub = stem.strip_prefix(&folder_of(agent_id))?;
            (!sub.is_empty()).then(|| format!("{stem}/"))
        }
        WriteTarget::Room(room) => {
            let base = format!("rooms/{room}/");
            let sub = stem.strip_prefix(&base)?;
            (!sub.is_empty()).then(|| format!("{stem}/"))
        }
        WriteTarget::Outside => None,
    }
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
            return Ok(scope_refused_for(&caller.agent_id, path));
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
            return Ok(scope_refused_for(&caller.agent_id, path));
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

    pub(super) async fn move_action(
        &self,
        caller: &Caller,
        from: &str,
        to: &str,
        expected_version: Option<i32>,
    ) -> Result<Value, Fail> {
        let Some((from_full, from_shared)) = self.guard_write(caller, from).await? else {
            return Ok(scope_refused_for(&caller.agent_id, from));
        };
        let Some((to_full, to_shared)) = self.guard_write(caller, to).await? else {
            return Ok(scope_refused_for(&caller.agent_id, to));
        };
        let mv = FileMove {
            from: from_full.clone(),
            to: to_full,
            to_folder: if to_shared {
                String::new()
            } else {
                folder_of(&caller.agent_id)
            },
            expected_version,
            folder_quota: if to_shared {
                self.limits.user_quota
            } else {
                self.limits.agent_quota
            },
        };
        let moved = self
            .files
            .move_file(caller, &mv)
            .await
            .map_err(super::fail::persisted)?;
        Ok(json!({
            "from": shown(&caller.agent_id, from_shared, &from_full),
            "to": shown(&caller.agent_id, to_shared, &moved.path),
            "version": moved.version,
            "size_bytes": moved.size_bytes,
        }))
    }

    pub(super) async fn delete_folder_action(
        &self,
        objects: &dyn ObjectStore,
        caller: &Caller,
        path: &str,
    ) -> Result<Value, Fail> {
        let trimmed = path.trim_end_matches('/');
        if trimmed.is_empty() {
            return Ok(scope_refused_for(&caller.agent_id, path));
        }
        let probe = format!("{trimmed}/_");
        let Some((full_leaf, shared)) = self.guard_write(caller, &probe).await? else {
            return Ok(scope_refused_for(&caller.agent_id, path));
        };
        let Some(prefix) = folder_prefix_of(&caller.agent_id, &full_leaf) else {
            return Ok(scope_refused_for(&caller.agent_id, path));
        };
        let removed = self
            .files
            .remove_prefix(caller, &prefix, FOLDER_DELETE_CAP)
            .await
            .map_err(super::fail::persisted)?;
        for key in &removed.discard {
            self.discard(objects, key).await;
        }
        let shown_prefix = shown(&caller.agent_id, shared, &prefix);
        Ok(json!({
            "path": shown_prefix,
            "deleted_count": removed.deleted_count,
            "has_more": removed.has_more,
        }))
    }
}
