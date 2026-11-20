//! `devflow changes <base>..<head>`: the changed files of a range, the ones that
//! define what the checks are, the skip markers added, and a hash of the lockfiles
//! and toolchain files at the head. The lists below are data, like the manifest
//! table in `map.rs`; nothing is read from the repository to extend them.

use std::fs;
use std::path::Path;

use regex::RegexSet;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::cli::Ctx;
use crate::git::{self, GitOutput};
use crate::map::{is_ci_file, MANIFESTS};
use crate::out::{Fail, Report};
use crate::search::is_test_path;
use crate::secrets::added_lines;

/// Version of the lists in this file; raised whenever one of them changes.
pub const CHANGES_LISTS_VERSION: u32 = 2;

/// Most changed files listed.
const CHANGED_MAX: usize = 2000;

/// Most skip markers listed.
const MARKERS_MAX: usize = 200;

/// Text of the exit-2 failure for a repository whose history can be rewritten.
pub const REFUSED: &str = "refused: grafts or a shallow repository";

/// Environment of every git run of `changes` and `secrets`.
const STRICT_ENV: &[(&str, &str)] = &[("GIT_NO_REPLACE_OBJECTS", "1"), ("GIT_ATTR_NOSYSTEM", "1")];

/// Config of every git run of `changes` and `secrets`, before the subcommand.
const STRICT_CONFIG: &[&str] = &["-c", "core.attributesFile=/dev/null"];

/// Flags of every diff `changes` runs.
const DIFF_FLAGS: &[&str] = &[
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--ignore-submodules=none",
    "--no-color",
];

/// File names that define the checks, besides the manifests.
const CHECK_NAMES: &[&str] = &[
    ".gitattributes",
    "Makefile",
    "makefile",
    "justfile",
    "Justfile",
    "GNUmakefile",
    ".npmrc",
    ".yarnrc",
    ".yarnrc.yml",
    ".pnpmfile.cjs",
    "pnpm-workspace.yaml",
    "bunfig.toml",
    "setup.cfg",
    "noxfile.py",
    "build.gradle.kts",
];

/// File name starts that define the checks.
const CHECK_PREFIXES: &[&str] = &[
    "jest.config.",
    "vitest.config.",
    "playwright.config.",
    "pytest.ini",
    "tox.ini",
    "conftest.py",
    ".mocharc",
    "karma.conf.",
    "vite.config.",
    "settings.gradle",
    "deno.json",
];

/// File name ends that define the checks.
const CHECK_SUFFIXES: &[&str] = &[".mk"];

/// Paths (at the root or below any folder) that define the checks.
const CHECK_PATHS: &[&str] = &[".cargo/config", ".cargo/config.toml"];

/// Folders (at the root or below any folder) whose files define the checks.
const CHECK_DIRS: &[&str] = &[".yarn/releases/"];

/// Patterns of an added line that skips, narrows or defers tests.
const SKIP_MARKERS: &[&str] = &[
    r"\.skip\(",
    r"\bxit\(",
    r"\bxdescribe\(",
    r"\bxtest\(",
    r"#\[ignore",
    r"@Ignore\b",
    r"@Disabled\b",
    r"pytest\.mark\.skip",
    r"\bt\.Skip\(",
    r"unittest\.skip",
    r"\.only\(",
    r"\bfit\(",
    r"\bfdescribe\(",
    r"pytest\.skip\(",
    r"\bxfail\b",
    r"\.todo\(",
    r"\bskipIf\b",
];

/// File names of lockfiles and toolchain files that go into `depsHash`.
const LOCKFILES: &[&str] = &[
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
    "Cargo.lock",
    "poetry.lock",
    "uv.lock",
    "Pipfile.lock",
    "go.sum",
    "go.mod",
    "Gemfile.lock",
    "composer.lock",
    "rust-toolchain",
    "rust-toolchain.toml",
    ".nvmrc",
    ".node-version",
    ".python-version",
    ".tool-versions",
];

/// One changed file of the range.
struct Change {
    /// `A`, `M` or `D`.
    status: String,
    /// Path in the repository.
    path: String,
    /// The file defines what the checks are.
    check: bool,
}

/// `devflow changes <base>..<head>`.
pub fn run(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let root = &ctx.repo.root;
    let (range, head) = parse_range(args)?;
    refuse_unsafe(root)?;
    let changes = changed(root, range)?;
    let markers = skip_markers(root, range)?;
    let deps = deps_hash(root, head)?;
    Ok(report(range, &changes, &markers, &deps))
}

/// Git through the wrapper with the extra hardening of `changes` and `secrets`.
pub fn strict_git(root: &Path, args: &[&str]) -> Result<GitOutput, Fail> {
    let all: Vec<&str> = STRICT_CONFIG.iter().chain(args).copied().collect();
    git::run_env(root, STRICT_ENV, &all)
}

/// Fails with [`REFUSED`] when the repository is shallow or has a non-empty grafts file.
pub fn refuse_unsafe(root: &Path) -> Result<(), Fail> {
    let shallow = strict_stdout(root, &["rev-parse", "--is-shallow-repository"])?;
    let grafts = strict_stdout(root, &["rev-parse", "--git-path", "info/grafts"])?;
    let grafted = fs::metadata(root.join(grafts.trim_end_matches('\n'))).is_ok_and(|m| m.len() > 0);
    if shallow.trim() != "false" || grafted {
        return Err(Fail::usage(REFUSED));
    }
    Ok(())
}

/// The stdout of a strict git run; a usage error naming the subcommand when it fails.
fn strict_stdout(root: &Path, args: &[&str]) -> Result<String, Fail> {
    let output = strict_git(root, args)?;
    if output.success() {
        return Ok(output.stdout);
    }
    let sub = args.iter().find(|arg| !arg.starts_with('-')).unwrap_or(&"");
    Err(Fail::usage(format!("git {sub} failed: {}", output.stderr)))
}

/// The one `<base>..<head>` argument, both full object ids; returns it and the head.
fn parse_range(args: &[String]) -> Result<(&str, &str), Fail> {
    let usage = || Fail::usage("usage: devflow changes <base>..<head> (full object ids)");
    let [range] = args else {
        return Err(usage());
    };
    match range.split_once("..") {
        Some((base, head)) if is_object_id(base) && is_object_id(head) => Ok((range, head)),
        _ => Err(usage()),
    }
}

fn is_object_id(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Every changed file of the range, in git's order; a type change counts as `M`.
fn changed(root: &Path, range: &str) -> Result<Vec<Change>, Fail> {
    let mut args = vec!["diff", "--name-status", "-z"];
    args.extend_from_slice(DIFF_FLAGS);
    args.extend_from_slice(&[range, "--"]);
    let text = strict_stdout(root, &args)?;
    let mut fields = text.split('\0');
    let mut found = Vec::new();
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        let status = if status == "T" { "M" } else { status };
        found.push(Change {
            status: status.to_owned(),
            path: path.to_owned(),
            check: is_check_file(path, status),
        });
    }
    Ok(found)
}

/// True when the file defines what the checks are, or is a deleted test file.
fn is_check_file(path: &str, status: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let under = |part: &str| path.starts_with(part) || path.contains(&format!("/{part}"));
    MANIFESTS.contains(&name)
        || is_ci_file(path)
        || CHECK_NAMES.contains(&name)
        || CHECK_PREFIXES.iter().any(|start| name.starts_with(start))
        || CHECK_SUFFIXES.iter().any(|end| name.ends_with(end))
        || CHECK_PATHS
            .iter()
            .any(|known| path == *known || path.ends_with(&format!("/{known}")))
        || CHECK_DIRS.iter().any(|dir| under(dir))
        || (status == "D" && is_test_path(path))
}

/// `path:line` of the added lines that match a skip marker, at most [`MARKERS_MAX`].
fn skip_markers(root: &Path, range: &str) -> Result<Vec<String>, Fail> {
    let mut args = vec!["-c", "core.quotepath=off", "diff", "--unified=0", "--text"];
    args.extend_from_slice(DIFF_FLAGS);
    args.extend_from_slice(&["--src-prefix=a/", "--dst-prefix=b/", range, "--"]);
    let diff = strict_stdout(root, &args)?;
    let set = RegexSet::new(SKIP_MARKERS).expect("skip marker patterns are valid");
    Ok(added_lines(&diff)
        .into_iter()
        .filter(|added| set.is_match(&added.text))
        .take(MARKERS_MAX)
        .map(|added| format!("{}:{}", added.path, added.line))
        .collect())
}

fn is_lockfile(name: &str) -> bool {
    LOCKFILES.contains(&name)
        || (name.starts_with("requirements")
            && name.rsplit_once('.').is_some_and(|(_, e)| e == "txt"))
}

/// sha256 hex over `path NUL blob-id LF` of every lockfile at `head`, in path order.
fn deps_hash(root: &Path, head: &str) -> Result<String, Fail> {
    let text = strict_stdout(root, &["ls-tree", "-r", "-z", "--full-tree", head])?;
    let mut entries: Vec<(&str, &str)> = text
        .split('\0')
        .filter_map(|entry| {
            let (meta, path) = entry.split_once('\t')?;
            let mut meta = meta.split(' ');
            let (kind, id) = (meta.nth(1)?, meta.next()?);
            let name = path.rsplit('/').next().unwrap_or(path);
            (kind == "blob" && is_lockfile(name)).then_some((path, id))
        })
        .collect();
    entries.sort_unstable();
    let mut hasher = Sha256::new();
    for (path, id) in entries {
        hasher.update(format!("{path}\0{id}\n"));
    }
    Ok(hex::encode(hasher.finalize()))
}

fn report(range: &str, changes: &[Change], markers: &[String], deps: &str) -> Report {
    let checks: Vec<&str> = changes
        .iter()
        .filter(|change| change.check)
        .map(|change| change.path.as_str())
        .collect();
    let shown = &changes[..changes.len().min(CHANGED_MAX)];
    let records: Vec<Value> = shown
        .iter()
        .map(|change| json!({ "path": change.path, "status": change.status }))
        .collect();
    let items = shown
        .iter()
        .map(|change| {
            let mark = if change.check { " check" } else { "" };
            format!("{} {}{mark}", change.status, change.path)
        })
        .collect();
    let head = format!(
        "changes {range}: {} file(s), {} check file(s), {} skip marker(s)",
        changes.len(),
        checks.len(),
        markers.len()
    );
    Report {
        head: vec![head],
        items,
        data: json!({
            "changed": records,
            "truncated": changes.len() > CHANGED_MAX,
            "checkFiles": checks,
            "skipMarkers": markers,
            "depsHash": deps,
            "listsVersion": CHANGES_LISTS_VERSION,
        }),
        findings: false,
    }
}
