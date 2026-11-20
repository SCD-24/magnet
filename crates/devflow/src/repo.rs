//! Repo root discovery, the repo key, and the per-repo state and logs folders.

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::out::Fail;

/// Hex characters of the root's sha256 that go into the repo key.
const KEY_HASH_CHARS: usize = 8;

/// Folder under `$HOME` that holds devflow's per-repo state.
const STATE_FOLDER: &str = ".devflow";

/// Folder under the repo's state folder that holds spilled output.
const LOGS_FOLDER: &str = "logs";

/// The git repository a command works on.
#[derive(Debug, Clone)]
pub struct Repo {
    /// Absolute, canonical path of the repo root (the folder holding `.git`).
    pub root: PathBuf,
    /// Repo folder name, `-`, then the first 8 hex of sha256 of the root path.
    pub key: String,
}

impl Repo {
    /// Finds the repo whose root is `start` or the nearest ancestor holding `.git`.
    pub fn discover(start: &Path) -> Result<Self, Fail> {
        let start = start
            .canonicalize()
            .map_err(|err| Fail::usage(format!("cannot open {}: {err}", start.display())))?;
        let root = start
            .ancestors()
            .find(|dir| dir.join(".git").exists())
            .ok_or_else(|| {
                Fail::usage(format!("not inside a git repository: {}", start.display()))
            })?
            .to_path_buf();
        let key = repo_key(&root);
        Ok(Self { root, key })
    }

    /// A plain folder that is not a git repository, such as a verify tree.
    pub fn plain(root: &Path) -> Result<Self, Fail> {
        let root = root
            .canonicalize()
            .map_err(|err| Fail::usage(format!("cannot open {}: {err}", root.display())))?;
        if !root.is_dir() {
            return Err(Fail::usage(format!("not a folder: {}", root.display())));
        }
        let key = repo_key(&root);
        Ok(Self { root, key })
    }

    /// A folder that is itself a bare git repository: `HEAD`, `objects` and `refs`
    /// directly inside it and no `.git`.
    pub fn bare(root: &Path) -> Result<Self, Fail> {
        let root = root
            .canonicalize()
            .map_err(|err| Fail::usage(format!("cannot open {}: {err}", root.display())))?;
        let bare = root.join("HEAD").is_file()
            && root.join("objects").is_dir()
            && root.join("refs").is_dir()
            && !root.join(".git").exists();
        if !bare {
            return Err(Fail::usage(format!(
                "not a bare git repository: {}",
                root.display()
            )));
        }
        let key = repo_key(&root);
        Ok(Self { root, key })
    }

    /// `$HOME/.devflow/<repo-key>`.
    pub fn state_dir(&self) -> Result<PathBuf, Fail> {
        let home = std::env::var_os("HOME")
            .filter(|home| !home.is_empty())
            .ok_or_else(|| Fail::missing("HOME is not set"))?;
        Ok(PathBuf::from(home).join(STATE_FOLDER).join(&self.key))
    }

    /// `$HOME/.devflow/<repo-key>/logs`.
    pub fn logs_dir(&self) -> Result<PathBuf, Fail> {
        Ok(self.state_dir()?.join(LOGS_FOLDER))
    }
}

/// Repo folder name plus the first 8 hex of sha256 of the absolute root path.
#[must_use]
pub fn repo_key(root: &Path) -> String {
    let name = root
        .file_name()
        .map_or_else(String::new, |name| name.to_string_lossy().into());
    let digest = hex::encode(Sha256::digest(root.as_os_str().as_encoded_bytes()));
    format!("{name}-{}", &digest[..KEY_HASH_CHARS])
}
