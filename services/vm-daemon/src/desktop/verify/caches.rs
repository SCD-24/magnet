use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub(crate) const VERIFY_DIR: &str = ".magnet-verify";
pub(crate) const KEPT_COMMITS: usize = 3;
pub(crate) const SHARED_STORES: [(&str, &str); 2] = [
    ("npm_config_cache", "npm"),
    ("npm_config_store_dir", "pnpm"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Places {
    pub base: String,
    pub agent_dir: String,
    pub key_dir: String,
    pub commit_dir: String,
    pub deps: String,
    pub build: String,
    pub store: String,
    pub run: String,
}

impl Places {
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

    #[must_use]
    pub fn stage(&self) -> String {
        format!("{}/stage.git", self.run)
    }

    #[must_use]
    pub fn tree(&self) -> String {
        format!("{}/tree", self.run)
    }

    #[must_use]
    pub fn home(&self) -> String {
        format!("{}/home", self.run)
    }

    #[must_use]
    pub fn tmp(&self) -> String {
        format!("{}/tmp", self.run)
    }

    #[must_use]
    pub fn stores(&self) -> Vec<String> {
        let dir = |(_, name): &(&str, &str)| format!("{}/{name}", self.store);
        SHARED_STORES.iter().map(dir).collect()
    }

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

fn own_dir(path: &Path, owner: u32) -> Option<fs::Metadata> {
    let meta = fs::symlink_metadata(path).ok()?;
    (meta.is_dir() && meta.uid() == owner).then_some(meta)
}

fn own_entries(dir: &Path, owner: u32) -> Vec<(PathBuf, SystemTime)> {
    let listed = own_dir(dir, owner).and_then(|_| fs::read_dir(dir).ok());
    let paths = listed.into_iter().flatten().flatten().map(|e| e.path());
    let timed = |path: PathBuf| {
        let modified = own_dir(&path, owner)?.modified().ok()?;
        Some((path, modified))
    };
    paths.filter_map(timed).collect()
}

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
