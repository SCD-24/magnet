//! `devflow doctor`: git identity, toolchains, fetch hosts, resources and repo state.

use std::collections::BTreeSet;
use std::ffi::{CString, OsString};
use std::fs;
use std::mem::MaybeUninit;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use regex::Regex;
use serde_json::json;

use crate::cli::Ctx;
use crate::git;
use crate::out::{Fail, Report};

/// Title of the one block that asks for everything missing.
const ASK_TITLE: &str = "Ask the user for:";

/// Largest manifest or lockfile read for hosts.
const MAX_MANIFEST_BYTES: u64 = 2 * 1024 * 1024;

const KIB_PER_MIB: u64 = 1024;
const BYTES_PER_MIB: u64 = 1024 * 1024;
const EXEC_BITS: u32 = 0o111;
const MEMINFO: &str = "/proc/meminfo";
const PROC_DIR: &str = "/proc";
const IDENTITY_KEYS: [&str; 2] = ["user.name", "user.email"];

/// Host of a URL (`scheme://[user@]host`) or of an scp-style `git@host:` address.
const HOST_PATTERN: &str = r#"[A-Za-z][A-Za-z0-9+.-]*://(?:[^\s@/'"<>]+@)?([A-Za-z0-9][A-Za-z0-9.-]*)|git@([A-Za-z0-9][A-Za-z0-9.-]*):"#;

/// Files whose URLs name the hosts a build will fetch from (`*` matches any run).
const HOST_FILES: &str = "package*.json pnpm-lock.yaml *.lock Cargo.toml pyproject.toml \
    requirements*.txt go.mod pom.xml build.gradle* Gemfile Pipfile";

/// Git state that means an operation is half done: marker inside the git dir, name.
const OPERATIONS: &[(&str, &str)] = &[
    ("MERGE_HEAD", "merge"),
    ("rebase-merge", "rebase"),
    ("rebase-apply", "rebase"),
    ("CHERRY_PICK_HEAD", "cherry-pick"),
];

/// A toolchain: name, the tracked file names that imply it, and the commands it
/// needs (each a list of alternative names; any one on PATH satisfies it).
type Toolchain = (
    &'static str,
    &'static [&'static str],
    &'static [&'static [&'static str]],
);

#[rustfmt::skip]
const TOOLCHAINS: &[Toolchain] = &[
    ("node", &["package.json"], &[&["node"], &["npm"]]),
    ("pnpm", &["pnpm-lock.yaml"], &[&["pnpm"]]),
    ("yarn", &["yarn.lock"], &[&["yarn"]]),
    ("cargo", &["Cargo.toml"], &[&["cargo"]]),
    ("python", &["pyproject.toml", "requirements*.txt"], &[&["python3", "python"], &["pip3", "pip"]]),
    ("go", &["go.mod"], &[&["go"]]),
    ("java (maven)", &["pom.xml"], &[&["java"], &["mvn"]]),
    ("java (gradle)", &["build.gradle", "build.gradle.kts"], &[&["java"], &["gradle"]]),
    ("ruby", &["Gemfile"], &[&["ruby"], &["bundle"]]),
    ("make", &["Makefile"], &[&["make"]]),
    ("docker", &["Dockerfile", "docker-compose.yml"], &[&["docker"]]),
];

/// A command that is not on PATH and the manifest that needs it.
type Missing = (&'static str, String);

/// Everything doctor learned about the repo and the computer.
struct Facts {
    identity_missing: Vec<&'static str>,
    toolchains: Vec<String>,
    missing: Vec<Missing>,
    hosts: BTreeSet<String>,
    mem_mib: Option<u64>,
    cpus: usize,
    disk_mib: Option<u64>,
    lock_live: bool,
    stale_lock: bool,
    operations: Vec<&'static str>,
}

/// `devflow doctor`.
pub fn run(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    if !args.is_empty() {
        return Err(Fail::usage("usage: devflow doctor"));
    }
    let facts = gather(&ctx.repo.root)?;
    let findings = !facts.identity_missing.is_empty()
        || !facts.missing.is_empty()
        || facts.stale_lock
        || !facts.operations.is_empty();
    Ok(Report {
        head: render(&facts),
        items: Vec::new(),
        data: data(&facts),
        findings,
    })
}

fn gather(root: &Path) -> Result<Facts, Fail> {
    let files = tracked_files(root)?;
    let gitdir = PathBuf::from(git_ok(root, &["rev-parse", "--absolute-git-dir"])?.trim());
    let home = std::env::var_os("HOME").filter(|home| !home.is_empty());
    let (toolchains, missing) = detect(&files, std::env::var_os("PATH"));
    let lock = gitdir.join("index.lock").exists();
    let lock_live = lock && live_git_in(root);
    Ok(Facts {
        identity_missing: identity_missing(root, home.as_deref().map(Path::new))?,
        toolchains,
        missing,
        hosts: hosts(root, &files),
        mem_mib: mem_total_mib(),
        cpus: std::thread::available_parallelism().map_or(1, std::num::NonZero::get),
        disk_mib: home
            .as_deref()
            .and_then(|home| free_disk_mib(home.as_ref())),
        lock_live,
        stale_lock: lock && !lock_live,
        operations: operations(&gitdir),
    })
}

fn tracked_files(root: &Path) -> Result<Vec<String>, Fail> {
    let names = git_ok(root, &["ls-files", "-z"])?;
    Ok(names
        .split('\0')
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect())
}

/// Stdout of a git run that must succeed.
fn git_ok(root: &Path, args: &[&str]) -> Result<String, Fail> {
    let out = git::run(root, args)?;
    if out.success() {
        return Ok(out.stdout);
    }
    Err(Fail::usage(format!(
        "git {} failed: {}",
        args[0], out.stderr
    )))
}

/// Identity keys with no value in the repo config or the user's own git config files.
/// The wrapper ignores global config, so the user's files are read with `--file`.
fn identity_missing(root: &Path, home: Option<&Path>) -> Result<Vec<&'static str>, Fail> {
    let mut missing = Vec::new();
    for key in IDENTITY_KEYS {
        if !has_identity_value(root, home, key)? {
            missing.push(key);
        }
    }
    Ok(missing)
}

fn has_identity_value(root: &Path, home: Option<&Path>, key: &str) -> Result<bool, Fail> {
    let local = git::run(root, &["config", "--get", key])?;
    if !local.stdout.trim().is_empty() {
        return Ok(true);
    }
    for file in user_config_files(home) {
        let args = [
            "config",
            "--includes",
            "--file",
            file.to_str().unwrap_or(""),
            "--get",
            key,
        ];
        if !git::run(root, &args)?.stdout.trim().is_empty() {
            return Ok(true);
        }
    }
    Ok(false)
}

fn user_config_files(home: Option<&Path>) -> Vec<PathBuf> {
    let Some(home) = home else {
        return Vec::new();
    };
    let xdg = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|dir| !dir.is_empty())
        .map_or_else(|| home.join(".config"), PathBuf::from);
    vec![home.join(".gitconfig"), xdg.join("git").join("config")]
}

fn name_matches(name: &str, pattern: &str) -> bool {
    match pattern.split_once('*') {
        Some((prefix, suffix)) => {
            name.len() >= prefix.len() + suffix.len()
                && name.starts_with(prefix)
                && name.ends_with(suffix)
        }
        None => name == pattern,
    }
}

/// True when the file's own name (not its folder) matches any pattern.
fn matches_any(path: &str, patterns: &[&str]) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    patterns.iter().any(|pattern| name_matches(name, pattern))
}

/// One line per toolchain the tracked files imply, and the commands not on PATH.
fn detect(files: &[String], path_var: Option<OsString>) -> (Vec<String>, Vec<Missing>) {
    let dirs: Vec<PathBuf> = std::env::split_paths(&path_var.unwrap_or_default()).collect();
    let (mut lines, mut missing) = (Vec::new(), Vec::new());
    for &(name, patterns, commands) in TOOLCHAINS {
        let Some(manifest) = files.iter().find(|file| matches_any(file, patterns)) else {
            continue;
        };
        let mut parts = Vec::new();
        for alternatives in commands {
            let found = alternatives.iter().any(|name| on_path(name, &dirs));
            parts.push(format!(
                "{} {}",
                alternatives[0],
                if found { "ok" } else { "MISSING" }
            ));
            if !found {
                missing.push((alternatives[0], manifest.clone()));
            }
        }
        lines.push(format!("  {name} ({manifest}): {}", parts.join(", ")));
    }
    (lines, missing)
}

/// True when `name` is an executable file in one of `dirs`; nothing is run.
fn on_path(name: &str, dirs: &[PathBuf]) -> bool {
    dirs.iter().any(|dir| {
        fs::metadata(dir.join(name))
            .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & EXEC_BITS != 0)
    })
}

/// Hosts named by URLs in the tracked manifests and lockfiles; credentials are dropped.
fn hosts(root: &Path, files: &[String]) -> BTreeSet<String> {
    let pattern = Regex::new(HOST_PATTERN).expect("host pattern is valid");
    let names: Vec<&str> = HOST_FILES.split_whitespace().collect();
    let mut found = BTreeSet::new();
    for file in files.iter().filter(|file| matches_any(file, &names)) {
        let path = root.join(file);
        let small = fs::metadata(&path).is_ok_and(|meta| meta.len() <= MAX_MANIFEST_BYTES);
        let text = if small {
            fs::read_to_string(&path).unwrap_or_default()
        } else {
            String::new()
        };
        for caps in pattern.captures_iter(&text) {
            let host = caps.get(1).or_else(|| caps.get(2)).map(|m| m.as_str());
            let host = host.map(|raw| raw.trim_end_matches('.').to_ascii_lowercase());
            found.extend(host.filter(|host| host.contains('.')));
        }
    }
    found
}

fn mem_total_mib() -> Option<u64> {
    let text = fs::read_to_string(MEMINFO).ok()?;
    let line = text.lines().find(|line| line.starts_with("MemTotal:"))?;
    let kib: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kib / KIB_PER_MIB)
}

fn free_disk_mib(path: &Path) -> Option<u64> {
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat = MaybeUninit::<libc::statvfs>::zeroed();
    // SAFETY: `c_path` is a NUL-terminated string and `stat` is a valid out-pointer.
    if unsafe { libc::statvfs(c_path.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return None;
    }
    // SAFETY: statvfs returned 0, so it filled the struct.
    let stat = unsafe { stat.assume_init() };
    Some(stat.f_bavail.saturating_mul(stat.f_frsize) / BYTES_PER_MIB)
}

/// True when a running `git` process has its working folder inside `root`.
fn live_git_in(root: &Path) -> bool {
    let entries = fs::read_dir(PROC_DIR).into_iter().flatten();
    entries.flatten().any(|entry| {
        let proc = entry.path();
        let comm = fs::read_to_string(proc.join("comm")).unwrap_or_default();
        comm.trim() == "git"
            && fs::read_link(proc.join("cwd")).is_ok_and(|cwd| cwd.starts_with(root))
    })
}

fn operations(gitdir: &Path) -> Vec<&'static str> {
    let mut found: Vec<&'static str> = OPERATIONS
        .iter()
        .filter(|(marker, _)| gitdir.join(marker).exists())
        .map(|(_, name)| *name)
        .collect();
    found.dedup();
    found
}

fn render(facts: &Facts) -> Vec<String> {
    let none = |lines: Vec<String>, text: &str| {
        if lines.is_empty() {
            vec![format!("  {text}")]
        } else {
            lines
        }
    };
    let mut lines = vec![identity_line(facts), "toolchains:".to_owned()];
    lines.extend(none(facts.toolchains.clone(), "none detected"));
    lines.push("hosts:".to_owned());
    lines.extend(none(
        facts.hosts.iter().map(|host| format!("  {host}")).collect(),
        "none found",
    ));
    lines.push(resource_line(facts));
    lines.push("repo state:".to_owned());
    lines.extend(none(state_lines(facts), "clean"));
    lines.extend(ask_lines(facts));
    lines
}

fn resource_line(facts: &Facts) -> String {
    let mib =
        |value: Option<u64>| value.map_or_else(|| "unknown".to_owned(), |v| format!("{v} MiB"));
    format!(
        "resources: MemTotal {}, {} CPUs, {} free in home",
        mib(facts.mem_mib),
        facts.cpus,
        mib(facts.disk_mib)
    )
}

fn identity_line(facts: &Facts) -> String {
    if facts.identity_missing.is_empty() {
        return "git identity: ok".to_owned();
    }
    format!(
        "git identity: missing {}",
        facts.identity_missing.join(", ")
    )
}

fn state_lines(facts: &Facts) -> Vec<String> {
    let mut lines = Vec::new();
    if facts.stale_lock {
        lines.push("  stale index.lock with no live git process".to_owned());
    } else if facts.lock_live {
        lines.push("  index.lock held by a running git process".to_owned());
    }
    lines.extend(
        facts
            .operations
            .iter()
            .map(|op| format!("  {op} in progress")),
    );
    lines
}

/// The one block that lists every package and host to ask for, in a single batch.
fn ask_lines(facts: &Facts) -> Vec<String> {
    let mut lines = vec![ASK_TITLE.to_owned()];
    if !facts.identity_missing.is_empty() {
        lines.push(format!(
            "  - git identity: {}",
            facts.identity_missing.join(", ")
        ));
    }
    for (command, manifest) in &facts.missing {
        lines.push(format!("  - package: {command} (needed by {manifest})"));
    }
    lines.extend(facts.hosts.iter().map(|host| format!("  - host: {host}")));
    if lines.len() == 1 {
        lines.push("  nothing".to_owned());
    }
    lines
}

fn data(facts: &Facts) -> serde_json::Value {
    let missing: Vec<_> = facts
        .missing
        .iter()
        .map(|(command, manifest)| json!({ "command": command, "manifest": manifest }))
        .collect();
    json!({
        "identityMissing": facts.identity_missing,
        "missingCommands": missing,
        "hosts": facts.hosts,
        "memTotalMiB": facts.mem_mib,
        "cpus": facts.cpus,
        "freeDiskMiB": facts.disk_mib,
        "staleIndexLock": facts.stale_lock,
        "operations": facts.operations,
    })
}
