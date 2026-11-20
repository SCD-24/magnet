//! Where a verify run keeps its files, and which of them outlive it. A run's home and temp
//! folder are its own and go with it; the build and dependency caches are kept per commit, so
//! no run of another commit reads what this one wrote; only the package stores of
//! [`SHARED_STORES`] are shared across the commits of one cache key.

use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// Folder under the home root that holds the caches and trees of the verify runs.
pub(crate) const VERIFY_DIR: &str = ".magnet-verify";
/// How many commit folders of an agent a run start keeps besides the current one: the most
/// recently modified.
pub(crate) const KEPT_COMMITS: usize = 3;
/// The package stores shared by every commit of a cache key: `(environment variable, folder
/// under <cache key>/store)`. Writable in the setup, read-only in the checks.
///
/// Rule for adding a row: only a content-addressed store whose own tool checks every entry
/// against the lockfile's integrity value on every read may be shared. A cache a tool trusts
/// as it finds it (build output, an unpacked module folder, a registry index) belongs in the
/// commit's own `deps` or `build` folder instead.
pub(crate) const SHARED_STORES: [(&str, &str); 2] = [
    ("npm_config_cache", "npm"),
    ("npm_config_store_dir", "pnpm"),
];

/// Where a run keeps its files, all under `<home root>/.magnet-verify/<agent>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Places {
    /// `<home root>/.magnet-verify`: root's, `0711`.
    pub base: String,
    /// The agent's folder in it: root's, `0711`.
    pub agent_dir: String,
    /// The folder of the run's cache key: root's, `0711`.
    pub key_dir: String,
    /// The folder of the run's commit under the cache key, `c-<commit>`: root's, `0711`.
    pub commit_dir: String,
    /// The dependency cache of the commit; the checks only read it.
    pub deps: String,
    /// The build cache of the commit.
    pub build: String,
    /// The folder of the shared package stores of the cache key: root's, `0711`.
    pub store: String,
    /// The run's own folder, deleted when the run ends.
    pub run: String,
}

impl Places {
    /// The places of the run `run` of `agent` (both lowercase) at `commit`, with the caches
    /// of `cache_key`.
    #[must_use]
    pub fn new(home_root: &str, agent: &str, cache_key: &str, commit: &str, run: &str) -> Self {
        let base = format!("{home_root}/{VERIFY_DIR}");
        let agent_dir = format!("{base}/{agent}");
        let key_dir = format!("{agent_dir}/{cache_key}");
        let commit_dir = format!("{key_dir}/c-{commit}");
        Self {
            deps: format!("{commit_dir}/deps"),
            build: format!("{commit_dir}/build"),
            store: format!("{key_dir}/store"),
            run: format!("{agent_dir}/runs/{run}"),
            commit_dir,
            key_dir,
            base,
            agent_dir,
        }
    }

    /// The bare repository the commit is fetched into.
    #[must_use]
    pub fn stage(&self) -> String {
        format!("{}/stage.git", self.run)
    }

    /// The clean tree of the commit, where setup and checks run.
    #[must_use]
    pub fn tree(&self) -> String {
        format!("{}/tree", self.run)
    }

    /// The run's own home, where the tools keep their configuration and state.
    #[must_use]
    pub fn home(&self) -> String {
        format!("{}/home", self.run)
    }

    /// The run's own temp folder.
    #[must_use]
    pub fn tmp(&self) -> String {
        format!("{}/tmp", self.run)
    }

    /// The folders of the [`SHARED_STORES`], in table order.
    #[must_use]
    pub fn stores(&self) -> Vec<String> {
        let dir = |(_, name): &(&str, &str)| format!("{}/{name}", self.store);
        SHARED_STORES.iter().map(dir).collect()
    }

    /// Points the tools' homes, temp folders and caches into the run's and the commit's folders.
    #[must_use]
    pub fn cache_env(&self) -> String {
        let (deps, build, home) = (&self.deps, &self.build, self.home());
        let stores = SHARED_STORES.iter().zip(self.stores());
        let stores: Vec<String> = stores
            .map(|((var, _), dir)| format!("{var}={dir}"))
            .collect();
        let stores = stores.join(" ");
        format!(
            "Environment=HOME={home} XDG_CACHE_HOME={home}/.cache XDG_CONFIG_HOME={home}/.config \
             XDG_DATA_HOME={home}/.local/share XDG_STATE_HOME={home}/.local/state TMPDIR={} \
             CARGO_HOME={deps}/cargo PIP_CACHE_DIR={deps}/pip GOMODCACHE={deps}/gomod \
             CARGO_TARGET_DIR={build}/target GOCACHE={build}/gocache {stores}",
            self.tmp()
        )
    }
}

/// Whether `path` is a real directory (not a symlink) of `owner`.
fn own_dir(path: &Path, owner: u32) -> Option<fs::Metadata> {
    let meta = fs::symlink_metadata(path).ok()?;
    (meta.is_dir() && meta.uid() == owner).then_some(meta)
}

/// The real directories of `owner` in `dir`, with their modification time; nothing when `dir`
/// itself is not one.
fn own_entries(dir: &Path, owner: u32) -> Vec<(PathBuf, SystemTime)> {
    let listed = own_dir(dir, owner).and_then(|_| fs::read_dir(dir).ok());
    let paths = listed.into_iter().flatten().flatten().map(|e| e.path());
    let timed = |path: PathBuf| {
        let modified = own_dir(&path, owner)?.modified().ok()?;
        Some((path, modified))
    };
    paths.filter_map(timed).collect()
}

/// The commit folders of the agent of `places` a run start removes: every `c-*` folder under
/// any of its cache keys, except the run's own and the [`KEPT_COMMITS`] most recently
/// modified. Only real directories of `owner` (root) are listed, so nothing is reached through
/// a symlink or in a place another user made.
#[must_use]
pub fn stale_commits(places: &Places, owner: u32) -> Vec<String> {
    let keys = own_entries(Path::new(&places.agent_dir), owner);
    let commit = |(path, _): &(PathBuf, SystemTime)| {
        let name = path.file_name().and_then(|n| n.to_str());
        name.is_some_and(|n| n.starts_with("c-")) && path != Path::new(&places.commit_dir)
    };
    let all = keys.iter().flat_map(|(key, _)| own_entries(key, owner));
    let mut commits: Vec<(PathBuf, SystemTime)> = all.filter(commit).collect();
    commits.sort_unstable_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let stale = commits.into_iter().skip(KEPT_COMMITS);
    stale
        .filter_map(|(path, _)| path.to_str().map(String::from))
        .collect()
}
