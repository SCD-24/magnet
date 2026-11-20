//! `devflow map` and `devflow map --check <paths-file>`: repo facts from `git ls-files`.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::cli::Ctx;
use crate::git;
use crate::out::{Fail, Report};

/// Most lines `devflow map` prints.
const MAX_LINES: usize = 60;

/// Most entries listed per section of the printed map.
const SECTION_ENTRIES: usize = 12;

/// File name of the stored map inside the repo's state folder.
const MAP_FILE: &str = "map.json";

/// Commit text when the repo has no commit yet.
const NO_COMMIT: &str = "none";

/// Path components whose files are vendored and skipped.
const VENDORED: &[&str] = &["node_modules", "vendor", "third_party"];

/// File names that count as manifests.
pub(crate) const MANIFESTS: &[&str] = &[
    "package.json",
    "Cargo.toml",
    "Makefile",
    "justfile",
    "pyproject.toml",
    "requirements.txt",
    "go.mod",
    "pom.xml",
    "build.gradle",
    "Gemfile",
];

/// Extension to language name.
const LANGUAGES: &[(&str, &str)] = &[
    ("rs", "Rust"),
    ("ts", "TypeScript"),
    ("tsx", "TypeScript"),
    ("js", "JavaScript"),
    ("jsx", "JavaScript"),
    ("mjs", "JavaScript"),
    ("py", "Python"),
    ("go", "Go"),
    ("java", "Java"),
    ("kt", "Kotlin"),
    ("rb", "Ruby"),
    ("c", "C"),
    ("h", "C"),
    ("cpp", "C++"),
    ("cs", "C#"),
    ("php", "PHP"),
    ("sh", "Shell"),
    ("swift", "Swift"),
];

/// Words that mark a root `*.md` file as rules for contributors.
const RULE_WORDS: &[&str] = &["AGENT", "RULES", "GUIDE"];

/// Facts about a repo at one moment, as stored in map.json.
#[derive(Debug, Default, Serialize, Deserialize)]
struct Map {
    commit: String,
    languages: BTreeMap<String, usize>,
    folders: BTreeMap<String, usize>,
    /// Manifest path to the sha256 of its content.
    manifests: BTreeMap<String, String>,
    commands: Vec<String>,
    rules: Vec<String>,
    ci: Vec<String>,
}

/// `devflow map` and `devflow map --check <paths-file>`.
pub fn run(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let root = &ctx.repo.root;
    let map_path = ctx.repo.state_dir()?.join(MAP_FILE);
    match args {
        [] => write_map(root, &map_path),
        [flag, paths] if flag == "--check" => check(root, &map_path, Path::new(paths)),
        _ => Err(Fail::usage("usage: devflow map [--check <paths-file>]")),
    }
}

fn write_map(root: &Path, map_path: &Path) -> Result<Report, Fail> {
    let map = gather(root)?;
    let text = serde_json::to_string_pretty(&map).map_err(|err| Fail::missing(err.to_string()))?;
    let dir = map_path.parent().unwrap_or(root);
    fs::create_dir_all(dir)
        .and_then(|()| fs::write(map_path, text))
        .map_err(|err| Fail::missing(format!("cannot write {}: {err}", map_path.display())))?;
    Ok(Report {
        head: render(&map),
        data: json!(map),
        ..Report::default()
    })
}

fn check(root: &Path, map_path: &Path, paths_file: &Path) -> Result<Report, Fail> {
    let Ok(stored) = fs::read_to_string(map_path) else {
        return Ok(verdict(&["no map.json: run devflow map".into()]));
    };
    let old: Map = serde_json::from_str(&stored)
        .map_err(|err| Fail::missing(format!("unreadable {}: {err}", map_path.display())))?;
    let listed = fs::read_to_string(paths_file)
        .map_err(|err| Fail::usage(format!("cannot read {}: {err}", paths_file.display())))?;
    let mut reasons = differences(&old, &gather(root)?);
    reasons.extend(missing_paths(root, &listed));
    Ok(verdict(&reasons))
}

fn verdict(reasons: &[String]) -> Report {
    let findings = !reasons.is_empty();
    let head = if findings {
        reasons.iter().map(|why| format!("stale: {why}")).collect()
    } else {
        vec!["map is current".to_owned()]
    };
    Report {
        head,
        data: json!({ "stale": findings }),
        findings,
        ..Report::default()
    }
}

fn missing_paths(root: &Path, listed: &str) -> Vec<String> {
    listed
        .lines()
        .map(str::trim)
        .filter(|path| !path.is_empty() && !root.join(path).exists())
        .map(|path| format!("listed path is gone: {path}"))
        .collect()
}

/// What changed in the manifests, the top-level folders or the declared commands.
fn differences(old: &Map, new: &Map) -> Vec<String> {
    let mut reasons = Vec::new();
    for (path, hash) in &new.manifests {
        match old.manifests.get(path) {
            None => reasons.push(format!("manifest added: {path}")),
            Some(before) if before != hash => reasons.push(format!("manifest changed: {path}")),
            Some(_) => {}
        }
    }
    for path in old
        .manifests
        .keys()
        .filter(|p| !new.manifests.contains_key(*p))
    {
        reasons.push(format!("manifest removed: {path}"));
    }
    if old.folders.keys().ne(new.folders.keys()) {
        reasons.push("top-level folders changed".into());
    }
    if old.commands != new.commands {
        reasons.push("declared commands changed".into());
    }
    reasons
}

fn gather(root: &Path) -> Result<Map, Fail> {
    let files = tracked_files(root)?;
    let mut map = Map {
        commit: head_commit(root)?,
        ..Map::default()
    };
    for file in &files {
        classify(root, file, &mut map);
    }
    map.commands.sort();
    map.commands.dedup();
    Ok(map)
}

fn tracked_files(root: &Path) -> Result<Vec<String>, Fail> {
    let out = git::run(root, &["ls-files", "-z"])?;
    if !out.success() {
        return Err(Fail::usage(format!("git ls-files failed: {}", out.stderr)));
    }
    Ok(out
        .stdout
        .split('\0')
        .filter(|name| !name.is_empty() && !is_vendored(name))
        .map(str::to_owned)
        .collect())
}

fn head_commit(root: &Path) -> Result<String, Fail> {
    let out = git::run(root, &["rev-parse", "HEAD"])?;
    Ok(if out.success() {
        out.stdout.trim().to_owned()
    } else {
        NO_COMMIT.to_owned()
    })
}

fn is_vendored(path: &str) -> bool {
    path.split('/').any(|part| VENDORED.contains(&part))
}

/// Adds one tracked file to every section it belongs to.
fn classify(root: &Path, file: &str, map: &mut Map) {
    let name = file.rsplit('/').next().unwrap_or(file);
    if let Some((folder, _)) = file.split_once('/') {
        *map.folders.entry(folder.to_owned()).or_default() += 1;
    }
    let ext = name.rsplit_once('.').map(|(_, ext)| ext);
    if let Some((_, lang)) = LANGUAGES.iter().find(|(known, _)| Some(*known) == ext) {
        *map.languages.entry((*lang).to_owned()).or_default() += 1;
    }
    if MANIFESTS.contains(&name) {
        add_manifest(root, file, name, map);
    }
    if is_rule_file(file) {
        map.rules.push(file.to_owned());
    }
    if is_ci_file(file) {
        map.ci.push(file.to_owned());
    }
}

fn add_manifest(root: &Path, file: &str, name: &str, map: &mut Map) {
    let Ok(bytes) = fs::read(root.join(file)) else {
        return;
    };
    map.manifests
        .insert(file.to_owned(), hex::encode(Sha256::digest(&bytes)));
    let dir = file.strip_suffix(name).unwrap_or("");
    let text = String::from_utf8_lossy(&bytes);
    map.commands.extend(
        declared(name, &text)
            .into_iter()
            .map(|cmd| format!("{dir}{cmd}")),
    );
}

/// Commands a manifest declares; nothing is inferred.
fn declared(name: &str, text: &str) -> Vec<String> {
    match name {
        "package.json" => npm_scripts(text),
        "Makefile" => targets(text, r"^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:($|[^=])", "make"),
        "justfile" => targets(
            text,
            r"^([A-Za-z0-9_][A-Za-z0-9_-]*)[^:=\n]*:($|[^=])",
            "just",
        ),
        "Cargo.toml" => cargo_members(text),
        _ => Vec::new(),
    }
}

fn npm_scripts(text: &str) -> Vec<String> {
    let value: serde_json::Value = serde_json::from_str(text).unwrap_or_default();
    let scripts = value.get("scripts").and_then(|s| s.as_object());
    scripts.map_or_else(Vec::new, |scripts| {
        scripts.keys().map(|key| format!("npm run {key}")).collect()
    })
}

fn targets(text: &str, pattern: &str, tool: &str) -> Vec<String> {
    let Ok(re) = Regex::new(&format!("(?m){pattern}")) else {
        return Vec::new();
    };
    re.captures_iter(text)
        .map(|cap| format!("{tool} {}", &cap[1]))
        .collect()
}

fn cargo_members(text: &str) -> Vec<String> {
    let (Ok(list), Ok(item)) = (
        Regex::new(r"(?s)\bmembers\s*=\s*\[(.*?)\]"),
        Regex::new(r#""([^"]+)""#),
    ) else {
        return Vec::new();
    };
    list.captures(text).map_or_else(Vec::new, |cap| {
        item.captures_iter(&cap[1])
            .map(|member| format!("cargo workspace member {}", &member[1]))
            .collect()
    })
}

fn is_rule_file(file: &str) -> bool {
    if file.contains('/') {
        return false;
    }
    let upper = file.to_uppercase();
    upper.starts_with("README")
        || upper.starts_with("CONTRIBUTING")
        || file == ".editorconfig"
        || file == ".cursorrules"
        || (extension_is(file, "md") && RULE_WORDS.iter().any(|word| file.contains(word)))
}

fn extension_is(file: &str, wanted: &str) -> bool {
    Path::new(file)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(wanted))
}

pub(crate) fn is_ci_file(file: &str) -> bool {
    let workflow = file.strip_prefix(".github/workflows/").is_some_and(|rest| {
        !rest.contains('/') && (extension_is(rest, "yml") || extension_is(rest, "yaml"))
    });
    workflow || file == ".gitlab-ci.yml" || file == ".circleci/config.yml"
}

/// The printed map: at most `MAX_LINES` lines, longest sections cut per section.
fn render(map: &Map) -> Vec<String> {
    let mut lines = vec![format!("HEAD {}", map.commit)];
    lines.push(section("languages", &ranked(&map.languages)));
    lines.push(section("folders", &ranked(&map.folders)));
    for (title, names) in [
        ("manifests", map.manifests.keys().cloned().collect()),
        ("commands", map.commands.clone()),
        ("rules", map.rules.clone()),
        ("ci", map.ci.clone()),
    ] {
        lines.push(format!("{title}:"));
        lines.extend(names.iter().take(SECTION_ENTRIES).map(|n| format!("  {n}")));
        if names.len() > SECTION_ENTRIES {
            lines.push(format!(
                "  ... {} more in map.json",
                names.len() - SECTION_ENTRIES
            ));
        }
    }
    if lines.len() > MAX_LINES {
        lines.truncate(MAX_LINES - 1);
        lines.push("... cut; full facts in map.json".into());
    }
    lines
}

/// `title: name count, ...` with the biggest counts first.
fn section(title: &str, ranked: &[(String, usize)]) -> String {
    let parts: Vec<String> = ranked
        .iter()
        .take(SECTION_ENTRIES)
        .map(|(name, count)| format!("{name} {count}"))
        .collect();
    format!("{title}: {}", parts.join(", "))
}

fn ranked(counts: &BTreeMap<String, usize>) -> Vec<(String, usize)> {
    let mut all: Vec<(String, usize)> = counts.iter().map(|(k, v)| (k.clone(), *v)).collect();
    all.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    all
}
