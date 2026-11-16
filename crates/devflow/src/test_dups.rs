//! `devflow test-dups`: repeated setup blocks and duplicate test names.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::path::Path;

use regex::Regex;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::cli::Ctx;
use crate::git;
use crate::out::{Fail, Report};

const USAGE: &str = "usage: devflow test-dups";
const NO_TESTS: &str = "no test files found";

/// Lines in a repeated block.
const BLOCK_LINES: usize = 6;

/// Files a block must appear in to be reported.
const MIN_FILES: usize = 3;

/// Occurrences that make a test name a duplicate.
const MIN_NAME_USES: usize = 2;

const TEST_DIRS: &[&str] = &["tests", "test", "__tests__", "spec"];
const TEST_MARKS: &[&str] = &[".test", ".spec", "_test"];

/// Patterns whose first group is a test name.
const NAME_PATTERNS: &[&str] = &[
    r#"\b(?:it|test|describe)\s*\(\s*["'`]([^"'`]+)["'`]"#,
    r"^\s*(?:async\s+)?def\s+(test\w*)",
    r"^\s*func\s+(Test\w+)",
    r"\bvoid\s+(test\w*)\s*\(",
];

/// Rust test functions: the name on the line after a test attribute.
const RUST_FN: &str = r"^\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)";

/// A test file's text, as non-blank lines with their file line numbers.
struct Source {
    path: String,
    lines: Vec<(usize, String)>,
}

/// A repeated block: where it starts in each file.
struct Block {
    places: Vec<(String, usize)>,
}

/// `devflow test-dups`.
pub fn run(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    if !args.is_empty() {
        return Err(Fail::usage(USAGE));
    }
    let sources = load(&ctx.repo.root)?;
    if sources.is_empty() {
        return Ok(Report {
            head: vec![NO_TESTS.to_owned()],
            ..Report::default()
        });
    }
    let blocks = repeated_blocks(&sources);
    let names = duplicate_names(&sources)?;
    Ok(report(sources.len(), &blocks, &names))
}

fn report(files: usize, blocks: &[Block], names: &[(String, Vec<String>)]) -> Report {
    let mut items: Vec<String> = blocks.iter().map(block_item).collect();
    items.extend(names.iter().map(|(name, at)| name_item(name, at)));
    let groups: Vec<_> = blocks
        .iter()
        .map(|b| json!({ "kind": "block", "places": places(b) }))
        .chain(
            names
                .iter()
                .map(|(n, at)| json!({ "kind": "name", "name": n, "places": at })),
        )
        .collect();
    Report {
        head: vec![format!("{files} test files, {} groups", items.len())],
        findings: !items.is_empty(),
        items,
        data: json!({ "groups": groups }),
    }
}

fn places(block: &Block) -> Vec<String> {
    block
        .places
        .iter()
        .map(|(f, l)| format!("{f}:{l}"))
        .collect()
}

fn block_item(block: &Block) -> String {
    let files = block.places.len();
    format!(
        "setup block of {BLOCK_LINES}+ lines in {files} files: {}",
        places(block).join(", ")
    )
}

fn name_item(name: &str, at: &[String]) -> String {
    format!("duplicate test name \"{name}\": {}", at.join(", "))
}

fn load(root: &Path) -> Result<Vec<Source>, Fail> {
    let out = git::run(root, &["ls-files", "-z"])?;
    if !out.success() {
        return Err(Fail::usage(format!("git ls-files failed: {}", out.stderr)));
    }
    let mut paths: Vec<&str> = out.stdout.split('\0').filter(|p| is_test_path(p)).collect();
    paths.sort_unstable();
    Ok(paths
        .into_iter()
        .filter_map(|path| {
            let text = fs::read_to_string(root.join(path)).ok()?;
            Some(Source {
                path: path.to_owned(),
                lines: numbered(&text),
            })
        })
        .collect())
}

/// Same convention as `devflow tests-for`.
fn is_test_path(path: &str) -> bool {
    let in_dir = Path::new(path).components().any(|part| {
        let part = part.as_os_str().to_string_lossy();
        TEST_DIRS.contains(&part.as_ref())
    });
    let stem = Path::new(path)
        .file_stem()
        .map_or_else(String::new, |stem| stem.to_string_lossy().into());
    let marked = TEST_MARKS.iter().any(|end| stem.ends_with(end));
    !path.is_empty() && (in_dir || marked || stem.starts_with("test_"))
}

/// Non-blank lines with whitespace collapsed to single spaces.
fn numbered(text: &str) -> Vec<(usize, String)> {
    text.lines()
        .enumerate()
        .map(|(at, line)| {
            (
                at + 1,
                line.split_whitespace().collect::<Vec<_>>().join(" "),
            )
        })
        .filter(|(_, line)| !line.is_empty())
        .collect()
}

fn window_hash(window: &[(usize, String)]) -> String {
    let mut hasher = Sha256::new();
    for (_, line) in window {
        hasher.update(line.as_bytes());
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

/// Window hashes of one file, in order, with the window's first line number.
fn windows(source: &Source) -> Vec<(String, usize)> {
    source
        .lines
        .windows(BLOCK_LINES)
        .map(|window| (window_hash(window), window[0].0))
        .collect()
}

/// Blocks seen in `MIN_FILES`+ files. Of a run of overlapping windows only the
/// first is reported, so one long repeated region is one group.
fn repeated_blocks(sources: &[Source]) -> Vec<Block> {
    let all: Vec<_> = sources.iter().map(windows).collect();
    let mut files: BTreeMap<&str, BTreeSet<usize>> = BTreeMap::new();
    for (at, hashes) in all.iter().enumerate() {
        for (hash, _) in hashes {
            files.entry(hash).or_default().insert(at);
        }
    }
    let shared: HashSet<&str> = files
        .iter()
        .filter(|(_, set)| set.len() >= MIN_FILES)
        .map(|(hash, _)| *hash)
        .collect();
    let mut groups: BTreeMap<&str, Block> = BTreeMap::new();
    for (source, hashes) in sources.iter().zip(&all) {
        for (index, (hash, line)) in hashes.iter().enumerate() {
            let continues = index > 0 && shared.contains(hashes[index - 1].0.as_str());
            if shared.contains(hash.as_str()) && !continues {
                let block = groups
                    .entry(hash)
                    .or_insert_with(|| Block { places: Vec::new() });
                block.places.push((source.path.clone(), *line));
            }
        }
    }
    groups.into_values().collect()
}

/// Test names used more than once, with every `file:line`, sorted by name.
fn duplicate_names(sources: &[Source]) -> Result<Vec<(String, Vec<String>)>, Fail> {
    let mut patterns = Vec::new();
    for pattern in NAME_PATTERNS.iter().chain(&[RUST_FN]) {
        patterns.push(Regex::new(pattern).map_err(|err| Fail::usage(err.to_string()))?);
    }
    let (rust, generic) = patterns.split_last().expect("patterns");
    let mut names: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for source in sources {
        for (line, name) in names_in(source, generic, rust) {
            names
                .entry(name)
                .or_default()
                .push(format!("{}:{line}", source.path));
        }
    }
    Ok(names
        .into_iter()
        .filter(|(_, at)| at.len() >= MIN_NAME_USES)
        .collect())
}

fn names_in(source: &Source, generic: &[Regex], rust: &Regex) -> Vec<(usize, String)> {
    let mut found = Vec::new();
    let mut after_attr = false;
    for (line, text) in &source.lines {
        let hit = generic.iter().find_map(|re| re.captures(text));
        let hit = hit.or_else(|| rust.captures(text).filter(|_| after_attr));
        if let Some(caps) = hit {
            found.push((*line, caps[1].to_owned()));
        }
        after_attr = is_test_attr(text) || (after_attr && text.starts_with("#["));
    }
    found
}

fn is_test_attr(text: &str) -> bool {
    text.starts_with("#[") && (text.contains("test]") || text.contains("test("))
}
