//! The per-folder scratch and cache directory of safe runs.

use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::time::{Duration, SystemTime};

use sha2::{Digest, Sha256};

use super::input::user_name;
use super::session::DesktopManager;
use super::session_unit::mkdir_as_agent;
use crate::error::DesktopError;
use crate::host::{Cmd, Limits};
use crate::shared::run_ok;
use crate::sync::safe_fs;

/// Name of the folder under the home root that holds every agent's safe-run scratch.
const SCRATCH_ROOT: &str = ".magnet-scratch";
/// Hex digits of a scratch key and of the random part of an overlay layer's name.
pub(super) const KEY_HEX_LEN: usize = 16;
/// The agent-owned folders of one scratch leaf.
const SUBDIRS: [&str; 9] = [
    "home",
    "tmp",
    "cache",
    "cargo-home",
    "target",
    "npm",
    "pip",
    "gocache",
    "gomod",
];
/// The folder of [`SUBDIRS`] that is emptied when the scratch is over its bound.
const TMP_DIR: &str = "tmp";
/// How long the size measurement of an agent's scratch may take.
const DU_TIMEOUT: Duration = Duration::from_secs(10);
/// Bytes of the size measurement's output kept, per stream.
const DU_OUTPUT_MAX_BYTES: usize = 4096;

/// The scratch and cache directory of one folder's safe runs.
pub(super) struct Scratch {
    /// The scratch leaf of the folder: `<home root>/.magnet-scratch/<agent>/<key>`.
    leaf: String,
    /// The agent's home.
    home: String,
}

/// Whether `name` is [`KEY_HEX_LEN`] lowercase hex digits: the shape of every name the daemon
/// makes up under the scratch root.
pub(super) fn is_key(name: &str) -> bool {
    name.len() == KEY_HEX_LEN
        && name
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

/// The scratch key of the absolute folder path `folder`.
fn key_of(folder: &str) -> String {
    let mut key = hex::encode(Sha256::digest(folder.as_bytes()));
    key.truncate(KEY_HEX_LEN);
    key
}

/// Whether `name` in the scratch leaf `leaf` is a directory owned by `uid`, and no symlink.
fn is_agent_subdir(leaf: &str, name: &str, uid: u32) -> bool {
    matches!(
        safe_fs::open_read(Path::new(leaf), name),
        Ok(Some(opened)) if opened.is_dir && opened.uid == uid
    )
}

/// The keys under `agent_dir` other than `own`, least recently modified first. The overlay
/// layers that live there are no keys, so a running safe run's layers are never among them.
fn other_keys_oldest_first(agent_dir: &str, own: &str) -> Vec<String> {
    let Ok(entries) = fs::read_dir(agent_dir) else {
        return Vec::new();
    };
    let mut keys: Vec<(SystemTime, String)> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let meta = fs::symlink_metadata(entry.path()).ok()?;
            let other = is_key(&name) && name != own && meta.is_dir();
            other.then_some((meta.modified().ok()?, name))
        })
        .collect();
    keys.sort();
    keys.into_iter().map(|(_, name)| name).collect()
}

impl DesktopManager {
    /// The folder holding every agent's safe-run scratch.
    pub(super) fn scratch_root(&self) -> String {
        format!("{}/{SCRATCH_ROOT}", self.cfg.home_root)
    }

    /// The folder holding the scratch leaves of the agent `id`, and the layers of its overlays.
    /// Root owns it and no unit sees it, so the agent cannot change what a name in it is.
    pub(super) fn scratch_agent_dir(&self, id: &str) -> String {
        format!("{}/{id}", self.scratch_root())
    }

    /// The scratch leaf of the safe runs of the agent `id` in its folder `cwd_rel`.
    pub(super) fn scratch_leaf(&self, id: &str, cwd_rel: &str) -> String {
        let folder = format!("{}/{cwd_rel}", self.home(&user_name(id)));
        format!("{}/{}", self.scratch_agent_dir(id), key_of(&folder))
    }

    /// Makes the scratch and cache directory of the safe runs in the agent's folder `cwd_rel`.
    pub(super) async fn prepare(&self, id: &str, cwd_rel: &str) -> Result<Scratch, DesktopError> {
        let user = user_name(id);
        let agent_dir = self.scratch_agent_dir(id);
        let leaf = self.scratch_leaf(id, cwd_rel);
        // Agents may traverse these two (to reach their own leaf) but not list them.
        for dir in [self.scratch_root(), agent_dir.clone()] {
            self.install_dir("0711", "root", &dir).await?;
        }
        self.bound_scratch(&agent_dir, &leaf).await;
        self.install_dir("0700", &user, &leaf).await?;
        self.make_subdirs(&user, &leaf).await?;
        let home = self.home(&user);
        Ok(Scratch { leaf, home })
    }

    /// Makes the folders of [`SUBDIRS`] in `leaf` with the agent's own uid. The agent can write
    /// the leaf, so root never creates, chowns or chmods a path inside it: a symlink planted
    /// there would redirect root. `mkdir`'s exit status says nothing (it is 0 on a planted
    /// symlink), so each folder is checked afterwards; one that is not the agent's own directory
    /// is removed and made once more, and the run is refused when it still is not.
    async fn make_subdirs(&self, user: &str, leaf: &str) -> Result<(), DesktopError> {
        let refused = |why: String| DesktopError::Policy(format!("safe run scratch {why}"));
        // The leaf sits in a root-owned folder: its owner is the agent root made it for.
        let owner = fs::symlink_metadata(leaf).map(|meta| meta.uid());
        let uid = owner.map_err(|e| refused(format!("cannot be read: {e}")))?;
        let host = self.host.as_ref();
        let dirs = SUBDIRS.map(|sub| format!("{leaf}/{sub}"));
        host.run(&mkdir_as_agent(user, dirs)).await?;
        for sub in SUBDIRS {
            if is_agent_subdir(leaf, sub, uid) {
                continue;
            }
            let dir = format!("{leaf}/{sub}");
            self.remove_tree(&dir).await?;
            host.run(&mkdir_as_agent(user, [dir])).await?;
            if !is_agent_subdir(leaf, sub, uid) {
                return Err(refused(format!(
                    "folder {sub} is not the agent's directory"
                )));
            }
        }
        Ok(())
    }

    /// Makes the directory `dir` with `mode`, owned by the user and group `owner`.
    pub(super) async fn install_dir(
        &self,
        mode: &str,
        owner: &str,
        dir: &str,
    ) -> Result<(), DesktopError> {
        let args = ["-d", "-m", mode, "-o", owner, "-g", owner, dir];
        run_ok(self.host.as_ref(), &Cmd::new("install", args)).await
    }

    /// Deletes `path` and everything under it, without leaving its filesystem. Only for paths
    /// the daemon built itself.
    pub(super) async fn remove_tree(&self, path: &str) -> Result<(), DesktopError> {
        let args = ["-rf", "--one-file-system", "--", path];
        run_ok(self.host.as_ref(), &Cmd::new("rm", args)).await
    }

    /// [`Self::remove_tree`], with a failure logged instead of returned.
    pub(super) async fn remove_tree_logged(&self, path: &str) {
        if let Err(e) = self.remove_tree(path).await {
            tracing::warn!(path, error = %e, "cannot remove a safe-run directory");
        }
    }

    /// Keeps the agent's scratch under its soft bound: while it is over, deletes the other
    /// folders' leaves, oldest first, and then this leaf's `tmp`. A size that cannot be measured
    /// ends the attempt: the bound is soft.
    async fn bound_scratch(&self, agent_dir: &str, leaf: &str) {
        let max = self.cfg.safe_scratch_max_bytes;
        if !self.scratch_over(agent_dir, max).await {
            return;
        }
        let own = leaf.rsplit('/').next().unwrap_or_default();
        for key in other_keys_oldest_first(agent_dir, own) {
            self.remove_tree_logged(&format!("{agent_dir}/{key}")).await;
            if !self.scratch_over(agent_dir, max).await {
                return;
            }
        }
        // The folder itself, never what it holds: were it a symlink, a path below it would
        // lead root elsewhere. `prepare` makes it again right after, as the agent.
        self.remove_tree_logged(&format!("{leaf}/{TMP_DIR}")).await;
    }

    /// Whether `agent_dir` holds more than `max` bytes; `false` when that cannot be measured.
    async fn scratch_over(&self, agent_dir: &str, max: u64) -> bool {
        let cmd = Cmd::new("du", ["-sx", "--block-size=1", agent_dir]);
        let limits = Limits {
            timeout: DU_TIMEOUT,
            max_stdout: DU_OUTPUT_MAX_BYTES,
            max_stderr: DU_OUTPUT_MAX_BYTES,
        };
        let bytes = match self.host.run_limited(&cmd, &limits).await {
            Ok(out) if out.status == Some(0) => String::from_utf8_lossy(&out.stdout)
                .split_whitespace()
                .next()
                .and_then(|n| n.parse::<u64>().ok()),
            _ => None,
        };
        if bytes.is_none() {
            tracing::warn!(
                agent_dir,
                "safe-run scratch size unknown: bound not applied"
            );
        }
        bytes.is_some_and(|n| n > max)
    }
}

impl Scratch {
    /// The systemd properties that give a unit the scratch and cache directory.
    pub(super) fn props(&self) -> Vec<String> {
        let (leaf, home) = (&self.leaf, &self.home);
        vec![
            format!("BindPaths={leaf}"),
            format!("ReadWritePaths={leaf}"),
            format!(
                "Environment=HOME={leaf}/home TMPDIR={leaf}/tmp XDG_CACHE_HOME={leaf}/cache \
                 CARGO_HOME={leaf}/cargo-home CARGO_TARGET_DIR={leaf}/target \
                 npm_config_cache={leaf}/npm PIP_CACHE_DIR={leaf}/pip GOCACHE={leaf}/gocache \
                 GOMODCACHE={leaf}/gomod RUSTUP_HOME={home}/.rustup"
            ),
        ]
    }
}

#[cfg(test)]
#[path = "scratch_tests.rs"]
mod tests;
