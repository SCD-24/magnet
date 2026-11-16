//! Safe runs: an `exec` whose writes to the agent's folder land in a throwaway overlay and are
//! discarded when the command ends.

use std::ffi::OsString;
use std::fs;
use std::io::Read;
use std::os::fd::{AsFd, AsRawFd};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};

use super::input::{bad_input, user_name};
use super::scratch::is_key;
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, HostError};
use crate::shared::run_ok;
use crate::sync::safe_fs::{self, Opened};

/// Name of the folder under the run root that holds the overlay mount points.
const SAFE_DIR: &str = "safe";
/// Most paths a safe run reports as discarded.
const MAX_DISCARDED_PATHS: usize = 200;
/// What follows the path of a file the run deleted.
const DELETED_SUFFIX: &str = " (deleted)";
/// Name prefix of an overlay's upper layer in the agent's scratch folder.
const UPPER_PREFIX: &str = "upper-";
/// Name prefix of an overlay's work directory in the agent's scratch folder.
const WORK_PREFIX: &str = "work-";
/// Where the random part of the layer names is read from.
const RANDOM_SOURCE: &str = "/dev/urandom";
/// Tool folders of the home a safe run sees read-only, relative to the home. Never the whole
/// `.cargo` and never `.npmrc`: they can hold credentials.
const READ_ONLY_TOOLS: [&str; 6] = [
    ".local/bin",
    ".local/lib",
    ".cargo/bin",
    ".rustup",
    ".nvm/versions",
    "go/bin",
];

/// Tells whether the entry at a path, with its `symlink_metadata`, is an overlay whiteout.
type Whiteout = fn(&Path, &fs::Metadata) -> bool;

/// The mounted throwaway overlay of one safe run.
pub(super) struct SafeRun {
    /// The agent's folder, opened without following a symlink: the overlay's lower layer.
    lower: Opened,
    /// The overlay's upper layer, which receives the run's writes.
    upper: String,
    /// The overlay's work directory.
    work: String,
    /// Where the overlay is mounted.
    mount_point: String,
    /// Absolute path of the agent's folder.
    folder: String,
    /// The agent's home.
    home: String,
}

/// Whether `cwd_rel` can stand inside a mount option string and a systemd property value.
fn fits_mount_options(cwd_rel: &str) -> bool {
    !cwd_rel
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, ':' | ',' | '\\'))
}

/// The folder `cwd_rel` under `home`, opened without following a symlink.
fn open_folder(home: &str, cwd_rel: &str) -> Result<Opened, DesktopError> {
    let refused = |why: &str| DesktopError::Policy(format!("safe run folder {why}"));
    match safe_fs::open_read(Path::new(home), cwd_rel) {
        Ok(Some(opened)) if opened.is_dir => Ok(opened),
        Ok(Some(_)) => Err(refused("is not a directory")),
        Ok(None) => Err(refused("does not exist")),
        Err(e) => Err(refused(&format!("cannot be opened: {e}"))),
    }
}

/// [`KEY_HEX_LEN`](super::scratch::KEY_HEX_LEN) random hex digits.
fn random_hex() -> Result<String, DesktopError> {
    let mut bytes = [0u8; super::scratch::KEY_HEX_LEN / 2];
    fs::File::open(RANDOM_SOURCE)
        .and_then(|mut source| source.read_exact(&mut bytes))
        .map_err(|e| HostError(format!("read {RANDOM_SOURCE}: {e}")))?;
    Ok(hex::encode(bytes))
}

/// Whether `name` is a layer name [`DesktopManager::begin`] makes.
fn is_layer_name(name: &str) -> bool {
    [UPPER_PREFIX, WORK_PREFIX]
        .iter()
        .any(|prefix| name.strip_prefix(prefix).is_some_and(is_key))
}

/// The names in `dir`, sorted; empty when it cannot be read. Names that are not UTF-8 are left
/// out: the daemon makes none.
fn dir_names(dir: &str) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    names.sort();
    names
}

/// Every upper layer and work directory left under the scratch root `root`.
fn stale_layers(root: &str) -> Vec<String> {
    let mut layers = Vec::new();
    for agent in dir_names(root) {
        let agent_dir = format!("{root}/{agent}");
        let names = dir_names(&agent_dir).into_iter();
        let stale = names.filter(|name| is_layer_name(name));
        layers.extend(stale.map(|name| format!("{agent_dir}/{name}")));
    }
    layers
}

/// Whether `meta` is an overlay whiteout: a character device with device number 0.
fn is_whiteout(_path: &Path, meta: &fs::Metadata) -> bool {
    meta.file_type().is_char_device() && meta.rdev() == 0
}

/// One directory of the upper layer being walked.
struct Frame {
    /// The directory.
    dir: PathBuf,
    /// Its path relative to the upper layer; empty for the layer itself.
    rel: String,
    /// Its names not yet visited, in sorted order.
    names: std::vec::IntoIter<OsString>,
    /// How many paths were listed when the walk entered it.
    listed_before: usize,
}

impl Frame {
    /// The frame of `dir`; a directory that cannot be read has no names.
    fn open(dir: PathBuf, rel: String, listed_before: usize) -> Self {
        let mut names: Vec<OsString> = fs::read_dir(&dir)
            .inspect_err(|e| tracing::warn!(error = %e, "cannot read a safe-run upper directory"))
            .map_or_default(|entries| {
                entries
                    .filter_map(Result::ok)
                    .map(|e| e.file_name())
                    .collect()
            });
        names.sort();
        Self {
            dir,
            rel,
            names: names.into_iter(),
            listed_before,
        }
    }
}

/// The walk of an upper layer: what it listed so far.
#[derive(Default)]
struct Walk {
    /// The listed paths, relative to the folder.
    paths: Vec<String>,
    /// Whether more than [`MAX_DISCARDED_PATHS`] paths existed.
    truncated: bool,
}

impl Walk {
    /// Lists `path`, or marks the walk truncated when the list is full.
    fn list(&mut self, path: String) {
        if self.paths.len() < MAX_DISCARDED_PATHS {
            self.paths.push(path);
        } else {
            self.truncated = true;
        }
    }

    /// Visits the entry `name` of `frame`: lists it, or returns its frame when it is a
    /// directory. A symlink is never followed.
    fn visit(&mut self, frame: &Frame, name: &OsString, whiteout: Whiteout) -> Option<Frame> {
        let path = frame.dir.join(name);
        let name = name.to_string_lossy();
        let rel = if frame.rel.is_empty() {
            name.into_owned()
        } else {
            format!("{}/{name}", frame.rel)
        };
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => return Some(Frame::open(path, rel, self.paths.len())),
            Ok(meta) if whiteout(&path, &meta) => self.list(format!("{rel}{DELETED_SUFFIX}")),
            Ok(_) => self.list(rel),
            Err(e) => tracing::warn!(error = %e, "cannot stat a safe-run upper entry"),
        }
        None
    }

    /// Leaves the directory of `done`: lists it when nothing under it was listed.
    fn leave(&mut self, done: Frame) {
        if self.paths.len() == done.listed_before && !done.rel.is_empty() {
            self.list(done.rel);
        }
    }
}

/// What the run wrote, read from its upper layer without following a symlink: at most
/// [`MAX_DISCARDED_PATHS`] paths relative to the folder, each directory's names in sorted
/// order, and whether more existed. A file, symlink or empty directory is its path, a whiteout
/// is its path followed by [`DELETED_SUFFIX`]; a directory holding listed entries is not listed.
fn discarded_writes(upper: &Path, whiteout: Whiteout) -> (Vec<String>, bool) {
    let mut walk = Walk::default();
    // A stack, not recursion: the agent decides how deep the layer is.
    let mut stack = vec![Frame::open(upper.to_path_buf(), String::new(), 0)];
    while let Some(frame) = stack.last_mut() {
        if walk.truncated {
            break;
        }
        match frame.names.next() {
            Some(name) => {
                if let Some(child) = walk.visit(frame, &name, whiteout) {
                    stack.push(child);
                }
            }
            None => {
                if let Some(done) = stack.pop() {
                    walk.leave(done);
                }
            }
        }
    }
    (walk.paths, walk.truncated)
}

impl DesktopManager {
    /// The folder holding the overlay mount points.
    fn safe_root(&self) -> String {
        format!("{}/{SAFE_DIR}", self.cfg.run_root)
    }

    /// Mounts the throwaway overlay of the agent's folder `cwd_rel` for the exec unit `unit`.
    pub(super) async fn begin(
        &self,
        id: &str,
        cwd_rel: &str,
        unit: &str,
    ) -> Result<SafeRun, DesktopError> {
        if !fits_mount_options(cwd_rel) {
            return Err(bad_input("malformed input arguments"));
        }
        let user = user_name(id);
        let lower = open_folder(&self.home(&user), cwd_rel)?;
        if self.home_owner(&user).await? != Some(lower.uid) {
            return Err(DesktopError::Policy(
                "safe run folder is not owned by the agent".into(),
            ));
        }
        self.mount_overlay(id, cwd_rel, unit, lower).await
    }

    /// Mounts the overlay whose lower layer is the already checked folder `lower`. When a step
    /// fails, what the earlier ones made is removed again.
    async fn mount_overlay(
        &self,
        id: &str,
        cwd_rel: &str,
        unit: &str,
        lower: Opened,
    ) -> Result<SafeRun, DesktopError> {
        let user = user_name(id);
        let home = self.home(&user);
        // Not in the scratch leaf: the agent can write that, and `mount` follows a symlink in
        // `upperdir=` and `workdir=`. Root's `install -d` is safe here for the same reason.
        let layers = self.scratch_agent_dir(id);
        let hex = random_hex()?;
        let run = SafeRun {
            lower,
            upper: format!("{layers}/{UPPER_PREFIX}{hex}"),
            work: format!("{layers}/{WORK_PREFIX}{hex}"),
            mount_point: format!("{}/{unit}", self.safe_root()),
            folder: format!("{home}/{cwd_rel}"),
            home,
        };
        if let Err(e) = self.mount_steps(&user, &run).await {
            self.discard(&run).await;
            return Err(e);
        }
        Ok(run)
    }

    /// Makes the layers and the mount point of `run`, then mounts its overlay.
    async fn mount_steps(&self, user: &str, run: &SafeRun) -> Result<(), DesktopError> {
        // Owned by the agent before the mount: with a root-owned upper layer the agent cannot
        // create a file at the overlay's root, and a chown after the mount does not help.
        self.install_dir("0700", user, &run.upper).await?;
        self.install_dir("0700", user, &run.work).await?;
        self.install_dir("0700", "root", &self.safe_root()).await?;
        self.install_dir("0700", "root", &run.mount_point).await?;
        let options = run.mount_options();
        let args = ["-t", "overlay", "overlay", "-o", &options, &run.mount_point];
        run_ok(self.host.as_ref(), &Cmd::new("mount", args)).await
    }

    /// Removes the layers and the mount point of `run`; failures are logged.
    async fn discard(&self, run: &SafeRun) {
        self.remove_tree_logged(&run.upper).await;
        self.remove_tree_logged(&run.work).await;
        self.remove_mount_point(&run.mount_point).await;
    }

    /// Removes the empty directory `mount_point`; a failure is logged.
    async fn remove_mount_point(&self, mount_point: &str) {
        let rmdir = Cmd::new("rmdir", ["--", mount_point]);
        if let Err(e) = run_ok(self.host.as_ref(), &rmdir).await {
            tracing::warn!(mount_point, error = %e, "cannot remove a safe-run mount point");
        }
    }

    /// Unmounts `mount_point`, lazily when the plain unmount fails; whether one of them worked.
    async fn unmount(&self, mount_point: &str) -> bool {
        for args in [vec![mount_point], vec!["-l", mount_point]] {
            let done = self.host.run(&Cmd::new("umount", args)).await;
            if done.is_ok_and(|out| out.ok()) {
                return true;
            }
        }
        false
    }

    /// Clears what safe runs left behind when the daemon last stopped: unmounts and removes
    /// every mount point, then removes every upper layer and work directory. Errors are logged.
    pub async fn sweep_safe_runs(&self) {
        let safe_root = self.safe_root();
        for unit in dir_names(&safe_root) {
            let mount_point = format!("{safe_root}/{unit}");
            // A mount point without a mount is expected: the unmount's failure says nothing.
            self.unmount(&mount_point).await;
            self.remove_mount_point(&mount_point).await;
        }
        for layer in stale_layers(&self.scratch_root()) {
            self.remove_tree_logged(&layer).await;
        }
    }
}

impl SafeRun {
    /// The overlay's mount options. The lower layer is the daemon's own descriptor of the
    /// folder, so no path of the agent is resolved again.
    fn mount_options(&self) -> String {
        format!(
            "lowerdir=/proc/{}/fd/{},upperdir={},workdir={},nosuid,nodev",
            std::process::id(),
            self.lower.as_fd().as_raw_fd(),
            self.upper,
            self.work
        )
    }

    /// The systemd properties of the overlay.
    pub(super) fn props(&self) -> Vec<String> {
        let (folder, home) = (&self.folder, &self.home);
        let overlay = [
            format!("BindPaths={}:{folder}", self.mount_point),
            format!("ReadWritePaths={folder}"),
        ];
        // The dash makes systemd skip a tool folder the home does not have.
        let tools = READ_ONLY_TOOLS.map(|tool| format!("BindReadOnlyPaths=-{home}/{tool}"));
        overlay.into_iter().chain(tools).collect()
    }

    /// Unmounts the overlay and returns the `discarded_writes` object
    /// `{"paths": [...], "truncated": bool}`.
    pub(super) async fn finish(self, manager: &DesktopManager) -> serde_json::Value {
        if !manager.unmount(&self.mount_point).await {
            tracing::error!(mount_point = %self.mount_point, "cannot unmount a safe-run overlay");
        }
        let upper = PathBuf::from(&self.upper);
        let walked =
            tokio::task::spawn_blocking(move || discarded_writes(&upper, is_whiteout)).await;
        let (paths, truncated) = walked.unwrap_or_else(|e| {
            tracing::error!(error = %e, "the walk of a safe-run upper layer failed");
            (Vec::new(), false)
        });
        manager.discard(&self).await;
        serde_json::json!({ "paths": paths, "truncated": truncated })
    }
}

#[cfg(test)]
#[path = "safe_mount_tests.rs"]
mod tests;
