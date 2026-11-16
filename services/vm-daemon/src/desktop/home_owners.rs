//! The uids and gids that own files under the home root. A new agent must not get one of them,
//! or it would inherit another agent's old files on the workspace disk.

use std::collections::HashSet;
use std::fs;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use super::session::{DesktopManager, MAX_AGENT_UID, MIN_AGENT_UID};
use crate::error::DesktopError;
use crate::host::{Cmd, HostError};

/// Every uid and gid on any entry under `home_root`, nested files included. Symlinks are not
/// followed (the link's own owner counts) and other filesystems are not entered. A missing root
/// or an entry that vanished mid-walk is no failure; any other I/O error is, since an unread
/// directory could hide an owner.
pub(super) async fn home_owners(home_root: &str) -> Result<HashSet<u32>, DesktopError> {
    let root = PathBuf::from(home_root);
    let walked = tokio::task::spawn_blocking(move || walk(&root)).await;
    let owners = walked.map_err(|e| failure(home_root, &e.to_string()))?;
    owners.map_err(|(path, e)| failure(&path.display().to_string(), &e.to_string()))
}

type WalkError = (PathBuf, io::Error);

fn walk(root: &Path) -> Result<HashSet<u32>, WalkError> {
    let mut owners = HashSet::new();
    let Some(top) = stat(root)? else {
        return Ok(owners);
    };
    let device = top.dev();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Some(entries) = read_dir(&dir)? else {
            continue;
        };
        for entry in entries {
            let path = entry.map_err(|e| (dir.clone(), e))?.path();
            let Some(meta) = stat(&path)? else { continue };
            owners.extend([meta.uid(), meta.gid()]);
            if meta.is_dir() && meta.dev() == device {
                stack.push(path);
            }
        }
    }
    owners.extend([top.uid(), top.gid()]);
    Ok(owners)
}

/// `symlink_metadata` of `path`; `None` when it does not exist.
fn stat(path: &Path) -> Result<Option<fs::Metadata>, WalkError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err((path.to_path_buf(), e)),
    }
}

fn read_dir(dir: &Path) -> Result<Option<fs::ReadDir>, WalkError> {
    match fs::read_dir(dir) {
        Ok(entries) => Ok(Some(entries)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err((dir.to_path_buf(), e)),
    }
}

fn failure(path: &str, reason: &str) -> DesktopError {
    tracing::error!(path, reason, "home_owners_walk_failed");
    DesktopError::Host(HostError(format!(
        "cannot list the owners of the files under {path}: {reason}"
    )))
}

impl DesktopManager {
    /// The uid owning the agent's home; `None` with no home. Refuses any uid outside the agent
    /// range, so a log is never read as root or a system account.
    pub(super) async fn home_owner(&self, user: &str) -> Result<Option<u32>, DesktopError> {
        let home = self.home(user);
        let out = self
            .host
            .run(&Cmd::new("stat", ["-c", "%u", &home]))
            .await?;
        if !out.ok() {
            return Ok(None);
        }
        match out.stdout.trim().parse() {
            Ok(uid) if (MIN_AGENT_UID..=MAX_AGENT_UID).contains(&uid) => Ok(Some(uid)),
            _ => Err(DesktopError::Policy(format!(
                "{home} is not owned by an agent uid"
            ))),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    fn me(path: &Path) -> (u32, u32) {
        let meta = fs::metadata(path).unwrap();
        (meta.uid(), meta.gid())
    }

    #[tokio::test]
    async fn a_nested_file_s_uid_and_gid_are_returned() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("a/b/c");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("f"), "x").unwrap();
        let (uid, gid) = me(&nested.join("f"));
        let owners = home_owners(dir.path().to_str().unwrap()).await.unwrap();
        assert!(owners.contains(&uid) && owners.contains(&gid), "{owners:?}");
    }

    #[tokio::test]
    async fn a_missing_home_root_is_empty() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("none");
        let owners = home_owners(missing.to_str().unwrap()).await.unwrap();
        assert!(owners.is_empty());
    }

    #[tokio::test]
    async fn an_unreadable_directory_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let locked = dir.path().join("locked");
        fs::create_dir(&locked).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let readable = fs::read_dir(&locked).is_ok();
        let result = home_owners(dir.path().to_str().unwrap()).await;
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).unwrap();
        if readable {
            return; // root ignores the mode, so there is no error to provoke
        }
        assert!(result.is_err());
    }
}
