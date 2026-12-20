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

const SCRATCH_ROOT: &str = ".magnet-scratch";
pub(super) const KEY_HEX_LEN: usize = 16;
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
const TMP_DIR: &str = "tmp";
const DU_TIMEOUT: Duration = Duration::from_secs(10);
const DU_OUTPUT_MAX_BYTES: usize = 4096;

pub(super) struct Scratch {
    leaf: String,
    home: String,
}

pub(super) fn is_key(name: &str) -> bool {
    name.len() == KEY_HEX_LEN
        && name
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

fn key_of(folder: &str) -> String {
    let mut key = hex::encode(Sha256::digest(folder.as_bytes()));
    key.truncate(KEY_HEX_LEN);
    key
}

fn is_agent_subdir(leaf: &str, name: &str, uid: u32) -> bool {
    matches!(
        safe_fs::open_read(Path::new(leaf), name),
        Ok(Some(opened)) if opened.is_dir && opened.uid == uid
    )
}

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
    pub(super) fn scratch_root(&self) -> String {
        format!("{}/{SCRATCH_ROOT}", self.cfg.home_root)
    }

    pub(super) fn scratch_agent_dir(&self, id: &str) -> String {
        format!("{}/{id}", self.scratch_root())
    }

    pub(super) fn scratch_leaf(&self, id: &str, cwd_rel: &str) -> String {
        let folder = format!("{}/{cwd_rel}", self.home(&user_name(id)));
        format!("{}/{}", self.scratch_agent_dir(id), key_of(&folder))
    }

    pub(super) async fn prepare(&self, id: &str, cwd_rel: &str) -> Result<Scratch, DesktopError> {
        let user = user_name(id);
        let agent_dir = self.scratch_agent_dir(id);
        let leaf = self.scratch_leaf(id, cwd_rel);
        for dir in [self.scratch_root(), agent_dir.clone()] {
            self.install_dir("0711", "root", &dir).await?;
        }
        self.bound_scratch(&agent_dir, &leaf).await;
        self.install_dir("0700", &user, &leaf).await?;
        self.make_subdirs(&user, &leaf).await?;
        let home = self.home(&user);
        Ok(Scratch { leaf, home })
    }

    async fn make_subdirs(&self, user: &str, leaf: &str) -> Result<(), DesktopError> {
        let refused = |why: String| DesktopError::Policy(format!("safe run scratch {why}"));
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

    pub(super) async fn install_dir(
        &self,
        mode: &str,
        owner: &str,
        dir: &str,
    ) -> Result<(), DesktopError> {
        let args = ["-d", "-m", mode, "-o", owner, "-g", owner, dir];
        run_ok(self.host.as_ref(), &Cmd::new("install", args)).await
    }

    pub(super) async fn remove_tree(&self, path: &str) -> Result<(), DesktopError> {
        let args = ["-rf", "--one-file-system", "--", path];
        run_ok(self.host.as_ref(), &Cmd::new("rm", args)).await
    }

    pub(super) async fn remove_tree_logged(&self, path: &str) {
        if let Err(e) = self.remove_tree(path).await {
            tracing::warn!(path, error = %e, "cannot remove a safe-run directory");
        }
    }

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
        self.remove_tree_logged(&format!("{leaf}/{TMP_DIR}")).await;
    }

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
