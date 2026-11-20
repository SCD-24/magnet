//! `devflow find`, `devflow tests-for` and `devflow impact`: text search over the repo.

use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};

use regex::Regex;

use crate::cli::Ctx;
use crate::git;
use crate::out::{Fail, Report};

/// First line of `find` and `impact`.
const TEXT_MATCH_LINE: &str = "text match: a miss is not proof of no use";
const NO_CTAGS: &str = "ctags is not on PATH: definitions were not searched";
const NO_RG: &str = "rg is not on PATH: references came from a plain walk of git ls-files";
const FIND_USAGE: &str = "usage: devflow find <name>... [--scope <dir>] (1 to 12 names)";
const TESTS_FOR_USAGE: &str = "usage: devflow tests-for <file>... | devflow tests-for --orphans";
const IMPACT_USAGE: &str = "usage: devflow impact <file>...";

/// Most names `find` takes.
const MAX_NAMES: usize = 12;
/// Most match lines shown for one name.
const MAX_LINES_PER_NAME: usize = 40;
/// Longest source line text kept in a match line.
const MAX_TEXT_CHARS: usize = 120;
/// Files larger than this are not read.
const MAX_SCAN_BYTES: u64 = 2_000_000;
/// Position of the kind letter in a ctags line.
const KIND_FIELD: usize = 3;

const CTAGS_FLAGS: &[&str] = &[
    "--options=NONE",
    "--sort=no",
    "-f",
    "-",
    "--fields=+n",
    "-L",
    "-",
];
const RG_FLAGS: &str =
    "--no-heading --with-filename --line-number --color never --no-messages -w -F -e";
const SCOPE: &str = "--scope";
const ORPHANS: &str = "--orphans";
const TEST_DIRS: &[&str] = &["tests", "test", "__tests__", "spec"];

/// Arguments after the common flags.
#[derive(Default)]
struct Args {
    names: Vec<String>,
    scope: Option<String>,
    orphans: bool,
}

fn parse(args: &[String], allowed: &[&str]) -> Result<Args, Fail> {
    let mut parsed = Args::default();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--" => parsed.names.extend(rest.by_ref().cloned()),
            SCOPE if allowed.contains(&SCOPE) => {
                let value = rest
                    .next()
                    .ok_or_else(|| Fail::usage("--scope needs a value"))?;
                parsed.scope = Some(value.clone());
            }
            ORPHANS if allowed.contains(&ORPHANS) => parsed.orphans = true,
            flag if flag.starts_with('-') => {
                return Err(Fail::usage(format!("unknown option: {flag}")));
            }
            _ => parsed.names.push(arg.clone()),
        }
    }
    Ok(parsed)
}

/// Tracked files, optionally only under `scope`.
fn tracked(ctx: &Ctx, scope: Option<&str>) -> Result<Vec<String>, Fail> {
    let mut args = vec!["ls-files", "-z", "--"];
    if let Some(scope) = scope {
        if !ctx.repo.root.join(scope).is_dir() {
            return Err(Fail::usage(format!("--scope is not a folder: {scope}")));
        }
        args.push(scope);
    }
    let out = git::run(&ctx.repo.root, &args)?;
    if !out.success() {
        return Err(Fail::usage(out.stderr.trim()));
    }
    let files = out.stdout.split('\0').filter(|name| !name.is_empty());
    Ok(files.map(str::to_owned).collect())
}

/// Runs a tool in the repo; `None` when it cannot be started (not on PATH).
fn run_tool(root: &Path, program: &str, args: &[&str], input: Option<String>) -> Option<Output> {
    let mut child = Command::new(program)
        .args(args)
        .current_dir(root)
        .env_remove("RIPGREP_CONFIG_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let writer = child.stdin.take().zip(input).map(|(mut pipe, data)| {
        std::thread::spawn(move || {
            let _ = pipe.write_all(data.as_bytes());
        })
    });
    let output = child.wait_with_output().ok();
    if let Some(writer) = writer {
        let _ = writer.join();
    }
    output
}

fn read_text(root: &Path, path: &str) -> Option<String> {
    let full = root.join(path);
    let meta = fs::metadata(&full).ok()?;
    let small = meta.is_file() && meta.len() <= MAX_SCAN_BYTES;
    small.then(|| fs::read_to_string(full).ok()).flatten()
}

/// Calls `visit(path, text)` for each readable text file.
fn scan(root: &Path, files: &[String], mut visit: impl FnMut(&str, &str)) {
    for path in files {
        if let Some(text) = read_text(root, path) {
            visit(path, &text);
        }
    }
}

fn clip(text: &str) -> String {
    text.trim().chars().take(MAX_TEXT_CHARS).collect()
}

fn word_regex(name: &str) -> Result<Regex, Fail> {
    compile(&format!(r"\b{}\b", regex::escape(name)))
}

fn compile(pattern: &str) -> Result<Regex, Fail> {
    Regex::new(pattern).map_err(|err| Fail::usage(format!("name too complex to search: {err}")))
}

/// `devflow find`.
pub fn find(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let mut parsed = parse(args, &[SCOPE])?;
    let mut seen = HashSet::new();
    parsed.names.retain(|name| seen.insert(name.clone()));
    if parsed.names.is_empty() || parsed.names.len() > MAX_NAMES {
        return Err(Fail::usage(FIND_USAGE));
    }
    let files = tracked(ctx, parsed.scope.as_deref())?;
    let root = &ctx.repo.root;
    let defs = definitions(root, &files, &parsed.names);
    let (refs, used_rg) = references(root, &files, &parsed)?;
    let mut head = vec![TEXT_MATCH_LINE.to_owned()];
    head.extend(defs.is_none().then(|| NO_CTAGS.to_owned()));
    head.extend((!used_rg).then(|| NO_RG.to_owned()));
    let items = blocks(&parsed.names, &defs.unwrap_or_default(), &refs);
    Ok(Report {
        head,
        items,
        ..Report::default()
    })
}

fn blocks(names: &[String], defs: &[Vec<String>], refs: &[Vec<String>]) -> Vec<String> {
    let mut items = Vec::new();
    for (at, name) in names.iter().enumerate() {
        let found = defs.get(at).map_or(&[][..], Vec::as_slice);
        name_block(name, found, &refs[at], &mut items);
    }
    items
}

fn name_block(name: &str, defs: &[String], refs: &[String], items: &mut Vec<String>) {
    let total = defs.len() + refs.len();
    let (d, r) = (defs.len(), refs.len());
    items.push(format!(
        "{name}: {total} matches ({d} definitions, {r} references)"
    ));
    items.extend(defs.iter().chain(refs).take(MAX_LINES_PER_NAME).cloned());
    if total > MAX_LINES_PER_NAME {
        let more = total - MAX_LINES_PER_NAME;
        items.push(format!("{name}: {more} more matches not shown"));
    }
}

/// Definition lines per name from ctags; `None` when ctags is not on PATH.
fn definitions(root: &Path, files: &[String], names: &[String]) -> Option<Vec<Vec<String>>> {
    let out = run_tool(root, "ctags", CTAGS_FLAGS, Some(files.join("\n")))?;
    let mut found: Vec<Vec<String>> = names.iter().map(|_| Vec::new()).collect();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        if let Some((tag, hit)) = parse_tag(line) {
            if let Some(at) = names.iter().position(|name| *name == tag) {
                found[at].push(hit);
            }
        }
    }
    Some(found)
}

fn parse_tag(line: &str) -> Option<(String, String)> {
    let fields: Vec<&str> = line.split('\t').collect();
    let number = fields
        .iter()
        .find_map(|field| field.strip_prefix("line:"))?;
    let kind = fields.get(KIND_FIELD).filter(|f| !f.contains(':'));
    let hit = format!(
        "def {}:{number}: [{}]",
        fields.get(1)?,
        kind.unwrap_or(&"?")
    );
    Some(((*fields.first()?).to_owned(), hit))
}

/// Whole-word reference lines per name, and whether rg did the search.
fn references(
    root: &Path,
    files: &[String],
    parsed: &Args,
) -> Result<(Vec<Vec<String>>, bool), Fail> {
    let scope = parsed.scope.as_deref();
    let names = parsed.names.iter();
    let with_rg: Option<Vec<_>> = names.map(|name| rg_name(root, name, scope)).collect();
    match with_rg {
        Some(found) => Ok((found, true)),
        None => Ok((walk(root, files, &parsed.names)?, false)),
    }
}

fn rg_name(root: &Path, name: &str, scope: Option<&str>) -> Option<Vec<String>> {
    let mut args: Vec<&str> = RG_FLAGS.split(' ').collect();
    args.extend([name, "--", scope.unwrap_or(".")]);
    let out = run_tool(root, "rg", &args, None)?;
    let text = String::from_utf8_lossy(&out.stdout);
    Some(text.lines().filter_map(parse_rg).collect())
}

fn parse_rg(line: &str) -> Option<String> {
    let (path, rest) = line.split_once(':')?;
    let (number, text) = rest.split_once(':')?;
    let path = path.trim_start_matches("./");
    Some(format!("ref {path}:{number}: {}", clip(text)))
}

fn walk(root: &Path, files: &[String], names: &[String]) -> Result<Vec<Vec<String>>, Fail> {
    let patterns = names.iter().map(|name| word_regex(name));
    let patterns = patterns.collect::<Result<Vec<_>, _>>()?;
    let mut found: Vec<Vec<String>> = names.iter().map(|_| Vec::new()).collect();
    scan(root, files, |path, text| {
        for (pattern, out) in patterns.iter().zip(found.iter_mut()) {
            for (index, line) in text.lines().enumerate() {
                if pattern.is_match(line) {
                    out.push(format!("ref {path}:{}: {}", index + 1, clip(line)));
                }
            }
        }
    });
    Ok(found)
}

pub(crate) fn is_test_path(path: &str) -> bool {
    let in_dir = Path::new(path).components().any(|part| {
        let part = part.as_os_str().to_string_lossy();
        TEST_DIRS.contains(&part.as_ref())
    });
    let stem = file_stem(path);
    let marked = [".test", ".spec", "_test"]
        .iter()
        .any(|end| stem.ends_with(end));
    in_dir || marked || stem.starts_with("test_")
}

fn file_stem(path: &str) -> String {
    let stem = Path::new(path).file_stem();
    stem.map_or_else(String::new, |stem| stem.to_string_lossy().into())
}

/// File stem without the test markers (`.test`, `.spec`, `_test`, `test_`).
fn subject_stem(path: &str) -> String {
    let stem = file_stem(path);
    let stem = stem.strip_prefix("test_").unwrap_or(&stem);
    let end = [".test", ".spec", "_test"]
        .iter()
        .find_map(|end| stem.strip_suffix(end));
    end.unwrap_or(stem).to_owned()
}

/// Matches the file's stem as a word or its import path (path without extension).
fn mention_regex(target: &str) -> Result<Regex, Fail> {
    let stem = regex::escape(&subject_stem(target));
    let import = Path::new(target).with_extension("");
    let import = regex::escape(&import.to_string_lossy());
    compile(&format!(r"\b{stem}\b|{import}"))
}

fn first_line(text: &str, pattern: &Regex) -> Option<usize> {
    let at = text.lines().position(|line| pattern.is_match(line));
    at.map(|at| at + 1)
}

/// `devflow tests-for`.
pub fn tests_for(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let parsed = parse(args, &[ORPHANS])?;
    if parsed.orphans != parsed.names.is_empty() {
        return Err(Fail::usage(TESTS_FOR_USAGE));
    }
    let files = tracked(ctx, None)?;
    let tests: Vec<&String> = files.iter().filter(|file| is_test_path(file)).collect();
    if parsed.orphans {
        return Ok(orphans(&files, &tests));
    }
    let mut items = Vec::new();
    for target in &parsed.names {
        items.extend(tests_of(&ctx.repo.root, target, &tests)?);
    }
    Ok(Report {
        items,
        ..Report::default()
    })
}

fn tests_of(root: &Path, target: &str, tests: &[&String]) -> Result<Vec<String>, Fail> {
    let pattern = mention_regex(target)?;
    let stem = subject_stem(target);
    let mut found = Vec::new();
    for test in tests.iter().filter(|test| test.as_str() != target) {
        let named = subject_stem(test) == stem;
        let text = read_text(root, test).unwrap_or_default();
        let how = if named { "name" } else { "mention" };
        if named || first_line(&text, &pattern).is_some() {
            found.push(format!("{target}: {test} ({how})"));
        }
    }
    if found.is_empty() {
        found.push(format!("{target}: no test files found"));
    }
    Ok(found)
}

/// Test files whose subject stem matches no other tracked file.
fn orphans(files: &[String], tests: &[&String]) -> Report {
    let subjects: Vec<String> = files
        .iter()
        .filter(|file| !is_test_path(file))
        .map(|file| subject_stem(file))
        .collect();
    let items: Vec<String> = tests
        .iter()
        .map(|test| (test, subject_stem(test)))
        .filter(|(_, stem)| !stem.is_empty() && !subjects.contains(stem))
        .map(|(test, stem)| format!("{test}: no module named {stem}"))
        .collect();
    Report {
        head: vec!["orphan test files (apparent subject module is gone)".to_owned()],
        findings: !items.is_empty(),
        items,
        ..Report::default()
    }
}

/// `devflow impact`.
pub fn impact(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let parsed = parse(args, &[])?;
    if parsed.names.is_empty() {
        return Err(Fail::usage(IMPACT_USAGE));
    }
    let files = tracked(ctx, None)?;
    let mut items = Vec::new();
    for target in &parsed.names {
        items.extend(impact_of(&ctx.repo.root, target, &files)?);
    }
    Ok(Report {
        head: vec![TEXT_MATCH_LINE.to_owned()],
        items,
        ..Report::default()
    })
}

fn impact_of(root: &Path, target: &str, files: &[String]) -> Result<Vec<String>, Fail> {
    let pattern = mention_regex(target)?;
    let mut hits = Vec::new();
    scan(root, files, |path, text| {
        if let Some(line) = first_line(text, &pattern).filter(|_| path != target) {
            hits.push(format!("  {path}:{line}"));
        }
    });
    let mut lines = vec![format!("{target}: {} files reference it", hits.len())];
    lines.extend(hits);
    Ok(lines)
}
