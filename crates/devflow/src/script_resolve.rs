use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::script::{Refusal, TEXT_MAX};

const SOURCE_MAX: u64 = 4 * 1024 * 1024;

#[derive(Debug)]
pub(crate) struct Resolved {
    pub kind: &'static str,
    pub name: String,
    pub text: String,
}

impl Resolved {
    pub(crate) fn none() -> Self {
        Self::of("none", "", String::new())
    }

    fn of(kind: &'static str, name: &str, text: String) -> Self {
        Self {
            kind,
            name: name.to_string(),
            text,
        }
    }
}

pub(crate) fn package_script(
    root: &Path,
    words: &[String],
    ran: bool,
) -> Result<Resolved, Refusal> {
    let name = canonical_name(&words[0], ran, &words[1 + usize::from(ran)]);
    scripts(root)
        .and_then(|scripts| runner_text(&scripts, name))
        .map(|text| Resolved::of("package-script", name, text))
        .ok_or(Refusal::Unresolved)
}

pub(crate) fn install(root: &Path, words: &[String]) -> Resolved {
    let name = words[1].as_str();
    scripts(root)
        .and_then(|scripts| runner_text(&scripts, name))
        .map_or_else(Resolved::none, |text| {
            Resolved::of("package-script", name, text)
        })
}

fn scripts(root: &Path) -> Option<Map<String, Value>> {
    read_source(root, "package.json")
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|json| json.get("scripts").and_then(Value::as_object).cloned())
}

fn canonical_name<'a>(runner: &str, ran: bool, name: &'a str) -> &'a str {
    if matches!(runner, "npm" | "pnpm") && !ran && matches!(name, "t" | "tst") {
        "test"
    } else {
        name
    }
}

fn runner_text(scripts: &Map<String, Value>, name: &str) -> Option<String> {
    let text = |key: &str| scripts.get(key).and_then(Value::as_str);
    let main = text(name)?;
    let (pre, post) = (format!("pre{name}"), format!("post{name}"));
    let parts = [
        (&pre[..], text(&pre)),
        (name, Some(main)),
        (&post[..], text(&post)),
    ];
    if parts[0].1.is_none() && parts[2].1.is_none() {
        return Some(main.to_string());
    }
    let lines: Vec<String> = parts
        .iter()
        .filter_map(|(key, body)| body.map(|body| format!("# {key}\n{body}")))
        .collect();
    Some(lines.join("\n"))
}

pub(crate) fn recipe(
    root: &Path,
    words: &[String],
    kind: &'static str,
) -> Result<Resolved, Refusal> {
    let (files, unique): (&[&str], bool) = if kind == "just" {
        (&["justfile", "Justfile"], true)
    } else {
        (&["GNUmakefile", "makefile", "Makefile"], false)
    };
    first_source(root, files, unique)
        .and_then(|source| recipe_body(&source, words.get(1).map(String::as_str), kind))
        .map(|(name, text)| Resolved::of(kind, &name, text))
        .ok_or(Refusal::Unresolved)
}

fn first_source(root: &Path, files: &[&str], unique: bool) -> Option<String> {
    let mut present = files
        .iter()
        .filter(|file| fs::symlink_metadata(root.join(file)).is_ok());
    let first = present.next()?;
    if unique && present.next().is_some() {
        return None;
    }
    read_source(root, first)
}

fn recipe_body(source: &str, wanted: Option<&str>, kind: &str) -> Option<(String, String)> {
    let lines: Vec<&str> = source.lines().collect();
    let (at, name) = lines.iter().enumerate().find_map(|(at, line)| {
        let names = header_names(line, kind)?;
        let name = match wanted {
            Some(wanted) => names.into_iter().find(|name| name == wanted)?,
            None => names.into_iter().find(|name| !name.starts_with('.'))?,
        };
        Some((at, name))
    })?;
    let body: Vec<&str> = lines[at + 1..]
        .iter()
        .copied()
        .take_while(|line| line.is_empty() || line.starts_with(['\t', ' ']))
        .collect();
    let indent = body
        .iter()
        .find(|line| !line.is_empty())
        .map_or(0, |line| line.len() - line.trim_start().len());
    let body: Vec<&str> = body
        .iter()
        .map(|line| line.get(indent..).unwrap_or(""))
        .collect();
    let text = body.join("\n").trim_end().to_string();
    Some((name, text))
}

fn header_names(line: &str, kind: &str) -> Option<Vec<String>> {
    if line.starts_with(['\t', ' ', '#']) || line.is_empty() {
        return None;
    }
    let colon = line.find(':')?;
    let (head, rest) = (&line[..colon], &line[colon + 1..]);
    if rest.starts_with(['=', ':']) || (kind == "make" && head.contains('=')) {
        return None;
    }
    let mut names = head.split_whitespace();
    if kind == "just" {
        return names
            .next()
            .map(|name| vec![name.trim_start_matches('@').to_string()]);
    }
    Some(names.map(str::to_string).collect())
}

pub(crate) fn script_file(root: &Path, path: &str) -> Result<Resolved, Refusal> {
    let file = safe_file(root, path).ok_or(Refusal::Unresolved)?;
    let size_ok = fs::metadata(&file).is_ok_and(|meta| meta.len() <= TEXT_MAX as u64);
    let text = size_ok.then(|| fs::read_to_string(&file).ok()).flatten();
    text.map(|text| Resolved::of("file", path, text))
        .ok_or(Refusal::TooBig)
}

fn safe_file(root: &Path, relative: &str) -> Option<PathBuf> {
    if relative.starts_with('/') {
        return None;
    }
    let mut path = root.to_path_buf();
    for part in relative
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
    {
        if part == ".." {
            return None;
        }
        path.push(part);
        if fs::symlink_metadata(&path).ok()?.file_type().is_symlink() {
            return None;
        }
    }
    (path != root && fs::symlink_metadata(&path).ok()?.is_file()).then_some(path)
}

fn read_source(root: &Path, name: &str) -> Option<String> {
    let path = safe_file(root, name)?;
    if fs::metadata(&path).ok()?.len() > SOURCE_MAX {
        return None;
    }
    fs::read_to_string(path).ok()
}
