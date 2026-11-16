//! `devflow outline <file>` and `devflow symbol <name>`: declarations and their source.
//!
//! Declarations come from universal-ctags when it runs, else from a plain-text
//! scan for common declaration keywords. Nesting is the indent of the declaring line.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use regex::Regex;
use serde_json::{json, Value};

use crate::cli::Ctx;
use crate::git;
use crate::out::{Fail, Report};

/// Most source lines `devflow symbol` prints for one declaration.
pub const MAX_SYMBOL_LINES: usize = 200;

/// The flag that narrows `devflow symbol` to a folder.
const SCOPE_FLAG: &str = "--scope";

/// The tag generator looked up on PATH.
const CTAGS: &str = "ctags";

/// Words that start a declaration in the plain-text fallback, with an optional
/// modifier prefix and generics, then the declared name.
const DECLARATION: &str = r"^\s*(?:(?:pub(?:\([^)]*\))?|export|default|async|abstract|unsafe|static|declare|const)\s+)*(fn|function|class|struct|enum|trait|impl|interface|type|mod|def|func|const)(?:\s+|<[^>]*>\s*)([A-Za-z_$][A-Za-z0-9_$]*)";

/// One declaration found in a file.
#[derive(Debug, Clone)]
struct Decl {
    name: String,
    kind: String,
    /// 1-based line.
    line: usize,
    /// Leading whitespace characters of the declaring line.
    indent: usize,
}

/// A tag as ctags reports it.
struct Tag {
    path: String,
    name: String,
    kind: String,
    line: usize,
}

/// Which finder produced the declarations.
#[derive(Clone, Copy)]
enum Finder {
    Ctags,
    TextFallback,
}

impl Finder {
    fn label(self) -> &'static str {
        match self {
            Self::Ctags => "ctags",
            Self::TextFallback => "text fallback (ctags is not available)",
        }
    }
}

/// Declarations per file (path relative to the repo root), and the finder used.
struct Found {
    finder: Finder,
    texts: BTreeMap<String, String>,
    decls: BTreeMap<String, Vec<Decl>>,
}

/// `devflow outline <file>`.
pub fn outline(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let [file] = args else {
        return Err(Fail::usage("usage: devflow outline <file>"));
    };
    let rel = resolve_file(&ctx.repo.root, file)?;
    let found = find_declarations(&ctx.repo.root, std::slice::from_ref(&rel));
    let decls = found.decls.get(&rel).map_or(&[][..], Vec::as_slice);
    Ok(Report {
        head: vec![format!("outline {rel} via {}", found.finder.label())],
        items: decls.iter().map(outline_line).collect(),
        data: json!({ "file": rel, "declarations": decls.iter().map(decl_json).collect::<Vec<_>>() }),
        findings: false,
    })
}

/// `devflow symbol <name> [--scope <dir>]`.
pub fn symbol(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let (name, scope) = symbol_args(args)?;
    let root = &ctx.repo.root;
    let files = list_files(root, scope)?;
    let found = find_declarations(root, &files);
    let (items, matches) = named_declarations(&found, name);
    let head = format!(
        "symbol {name} via {}: {} declaration(s)",
        found.finder.label(),
        matches.len()
    );
    Ok(Report {
        head: vec![head],
        items,
        data: json!({ "matches": matches }),
        findings: false,
    })
}

/// Source lines and match records of every declaration called `name`.
fn named_declarations(found: &Found, name: &str) -> (Vec<String>, Vec<Value>) {
    let (mut items, mut matches) = (Vec::new(), Vec::new());
    for (path, decls) in &found.decls {
        let text = &found.texts[path];
        for (index, decl) in decls.iter().enumerate().filter(|(_, d)| d.name == name) {
            let end = decl_end(decls, index, text.lines().count());
            matches.push(json!({ "path": path, "line": decl.line, "end": end, "kind": decl.kind }));
            items.extend(render(path, decl, end, text));
        }
    }
    (items, matches)
}

fn symbol_args(args: &[String]) -> Result<(&str, Option<&str>), Fail> {
    let usage = || Fail::usage("usage: devflow symbol <name> [--scope <dir>]");
    let (mut name, mut scope) = (None, None);
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if arg == SCOPE_FLAG {
            scope = Some(rest.next().ok_or_else(usage)?.as_str());
        } else if name.is_none() && !arg.starts_with('-') {
            name = Some(arg.as_str());
        } else {
            return Err(usage());
        }
    }
    Ok((name.ok_or_else(usage)?, scope))
}

/// The file as a path relative to the repo root; it must exist and lie inside the repo.
fn resolve_file(root: &Path, arg: &str) -> Result<String, Fail> {
    let given = Path::new(arg);
    let found = [given.to_path_buf(), root.join(given)]
        .into_iter()
        .filter_map(|path| path.canonicalize().ok())
        .find(|path| path.is_file());
    let path = found.ok_or_else(|| Fail::usage(format!("not a file: {arg}")))?;
    relative(root, &path)
}

fn relative(root: &Path, path: &Path) -> Result<String, Fail> {
    path.strip_prefix(root)
        .map(|rel| rel.to_string_lossy().into_owned())
        .map_err(|_| Fail::usage(format!("outside the repo: {}", path.display())))
}

/// Tracked files, optionally limited to `scope` (relative to the repo root, or absolute).
fn list_files(root: &Path, scope: Option<&str>) -> Result<Vec<String>, Fail> {
    let mut args = vec!["ls-files".to_owned(), "-z".to_owned()];
    if let Some(scope) = scope {
        args.extend(["--".to_owned(), scope_pathspec(root, scope)?]);
    }
    let output = git::run(root, &args)?;
    if !output.success() {
        return Err(Fail::usage(format!(
            "git ls-files failed: {}",
            output.stderr
        )));
    }
    let files = output.stdout.split('\0');
    Ok(files
        .filter(|file| !file.is_empty() && !file.contains('\n'))
        .map(str::to_owned)
        .collect())
}

fn scope_pathspec(root: &Path, scope: &str) -> Result<String, Fail> {
    let given = Path::new(scope);
    let rel: PathBuf = if given.is_absolute() {
        let full = given
            .canonicalize()
            .map_err(|err| Fail::usage(format!("cannot open {scope}: {err}")))?;
        PathBuf::from(relative(root, &full)?)
    } else {
        given.to_path_buf()
    };
    if !root.join(&rel).exists() {
        return Err(Fail::usage(format!("no such folder in the repo: {scope}")));
    }
    let text = rel.to_string_lossy().into_owned();
    Ok(if text.is_empty() {
        ".".to_owned()
    } else {
        text
    })
}

/// Reads the files and finds their declarations with ctags, else by text scan.
fn find_declarations(root: &Path, files: &[String]) -> Found {
    let texts: BTreeMap<String, String> = files
        .iter()
        .filter_map(|file| Some((file.clone(), std::fs::read_to_string(root.join(file)).ok()?)))
        .collect();
    let names: Vec<String> = texts.keys().cloned().collect();
    let (finder, decls) = match run_ctags(root, &names) {
        Some(tags) => (Finder::Ctags, ctags_decls(&tags, &texts)),
        None => (Finder::TextFallback, fallback_decls(&texts)),
    };
    Found {
        finder,
        texts,
        decls,
    }
}

/// Runs ctags once over the files; `None` when it is missing or fails.
fn run_ctags(root: &Path, files: &[String]) -> Option<Vec<Tag>> {
    let mut child = Command::new(CTAGS)
        .args(["--options=NONE", "--quiet", "--output-format=json"])
        .args(["--fields=+n", "-f", "-", "-L", "-"])
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let list = files.join("\n");
    let writer = std::thread::spawn(move || stdin.write_all(list.as_bytes()));
    let output = child.wait_with_output().ok()?;
    writer.join().ok()?.ok()?;
    output
        .status
        .success()
        .then(|| parse_tags(&String::from_utf8_lossy(&output.stdout)))
}

fn parse_tags(stdout: &str) -> Vec<Tag> {
    let text = |value: &Value, key: &str| value[key].as_str().map(str::to_owned);
    let tag = |value: Value| {
        Some(Tag {
            path: text(&value, "path")?,
            name: text(&value, "name")?,
            kind: text(&value, "kind").unwrap_or_default(),
            line: usize::try_from(value["line"].as_u64()?).ok()?,
        })
    };
    stdout
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|value| value["_type"] == "tag")
        .filter_map(tag)
        .collect()
}

fn ctags_decls(tags: &[Tag], texts: &BTreeMap<String, String>) -> BTreeMap<String, Vec<Decl>> {
    let mut decls: BTreeMap<String, Vec<Decl>> = BTreeMap::new();
    for tag in tags {
        let path = tag.path.trim_start_matches("./");
        let Some(text) = texts.get(path) else {
            continue;
        };
        let indent = text
            .lines()
            .nth(tag.line.saturating_sub(1))
            .map_or(0, indent_of);
        decls.entry(path.to_owned()).or_default().push(Decl {
            name: tag.name.clone(),
            kind: tag.kind.clone(),
            line: tag.line,
            indent,
        });
    }
    decls.values_mut().for_each(tidy);
    decls
}

fn fallback_decls(texts: &BTreeMap<String, String>) -> BTreeMap<String, Vec<Decl>> {
    let pattern = Regex::new(DECLARATION).expect("declaration pattern is valid");
    let mut decls = BTreeMap::new();
    for (path, text) in texts {
        let mut found: Vec<Decl> = text
            .lines()
            .enumerate()
            .filter_map(|(index, line)| {
                let caps = pattern.captures(line)?;
                Some(Decl {
                    name: caps[2].to_owned(),
                    kind: caps[1].to_owned(),
                    line: index + 1,
                    indent: indent_of(line),
                })
            })
            .collect();
        tidy(&mut found);
        decls.insert(path.clone(), found);
    }
    decls
}

/// Orders by line and drops a second tag for the same name on the same line.
fn tidy(decls: &mut Vec<Decl>) {
    decls.sort_by(|a, b| (a.line, &a.name).cmp(&(b.line, &b.name)));
    decls.dedup_by(|a, b| a.line == b.line && a.name == b.name);
}

fn indent_of(line: &str) -> usize {
    line.chars().take_while(|c| c.is_whitespace()).count()
}

/// Last line of the declaration: before the next declaration at the same or lower
/// nesting, or the end of the file; trailing blank lines are not part of it.
fn decl_end(decls: &[Decl], index: usize, total: usize) -> usize {
    let decl = &decls[index];
    let next = decls[index + 1..]
        .iter()
        .find(|other| other.line > decl.line && other.indent <= decl.indent);
    next.map_or(total, |other| other.line - 1).max(decl.line)
}

/// The declaration's header line and its source lines, cut at `MAX_SYMBOL_LINES`.
fn render(path: &str, decl: &Decl, end: usize, text: &str) -> Vec<String> {
    let body: Vec<&str> = text
        .lines()
        .skip(decl.line - 1)
        .take(end - decl.line + 1)
        .collect();
    let used = body
        .iter()
        .rposition(|line| !line.trim().is_empty())
        .map_or(1, |last| last + 1);
    let shown = used.min(MAX_SYMBOL_LINES);
    let last = decl.line + used - 1;
    let mut lines = vec![format!(
        "{path}:{}-{last} {} {}",
        decl.line, decl.kind, decl.name
    )];
    for (offset, line) in body.iter().take(shown).enumerate() {
        lines.push(format!("{}: {line}", decl.line + offset));
    }
    if used > shown {
        let more = used - shown;
        lines.push(format!(
            "... cut at {MAX_SYMBOL_LINES} lines: {more} more lines to line {last}"
        ));
    }
    lines
}

fn outline_line(decl: &Decl) -> String {
    format!("{}: {} {}", decl.line, decl.kind, decl.name)
}

fn decl_json(decl: &Decl) -> Value {
    json!({ "name": decl.name, "kind": decl.kind, "line": decl.line })
}
