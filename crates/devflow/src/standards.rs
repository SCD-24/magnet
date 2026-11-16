//! `devflow standards check <file>... --rules <json>`: file, function and nesting limits.
//!
//! Functions come from `outline` (ctags, else its text fallback). Their extent and
//! nesting are measured here: by brace depth, or by indent for `:`-headed bodies.

use regex::Regex;
use serde_json::{json, Value};

use crate::cli::Ctx;
use crate::out::{Fail, Report};
use crate::outline;

const USAGE: &str = "usage: devflow standards check <file>... --rules <json>";
const RULES_FLAG: &str = "--rules";

/// Declaration kinds (ctags long names and the fallback keywords) that are functions.
const FUNCTION_KINDS: &[&str] = &["function", "method", "fn", "def", "func"];

/// Strings and char literals, blanked before braces are counted.
const LITERAL: &str = r#""(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])'"#;

/// The limits given; a `None` limit is not checked.
#[derive(Debug, Default)]
struct Rules {
    file_lines: Option<usize>,
    function_lines: Option<usize>,
    nesting: Option<usize>,
}

/// One exceeded limit.
struct Finding {
    path: String,
    line: usize,
    rule: &'static str,
    subject: String,
    measured: usize,
    max: usize,
}

/// A function found in a file: name and 1-based declaring line.
struct Func {
    name: String,
    line: usize,
}

/// `devflow standards`.
pub fn run(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let (files, rules) = parse_args(args)?;
    let mut findings = Vec::new();
    for file in &files {
        findings.extend(check_file(ctx, file, &rules)?);
    }
    Ok(Report {
        head: vec![format!(
            "standards: {} file(s), {} finding(s)",
            files.len(),
            findings.len()
        )],
        items: findings.iter().map(Finding::text).collect(),
        data: json!({ "findings": findings.iter().map(Finding::json).collect::<Vec<_>>() }),
        findings: !findings.is_empty(),
    })
}

impl Finding {
    fn text(&self) -> String {
        format!(
            "{}:{} {} {} (max {})",
            self.path, self.line, self.subject, self.measured, self.max
        )
    }

    fn json(&self) -> Value {
        json!({
            "path": self.path, "line": self.line, "rule": self.rule,
            "subject": self.subject, "measured": self.measured, "max": self.max,
        })
    }
}

fn parse_args(args: &[String]) -> Result<(Vec<String>, Rules), Fail> {
    let rest = match args.split_first() {
        Some((first, rest)) if first == "check" => rest,
        _ => return Err(Fail::usage(USAGE)),
    };
    let (mut files, mut rules) = (Vec::new(), None);
    let mut rest = rest.iter();
    while let Some(arg) = rest.next() {
        if arg == RULES_FLAG {
            rules = Some(rest.next().ok_or_else(|| Fail::usage(USAGE))?);
        } else {
            files.push(arg.clone());
        }
    }
    match (files.is_empty(), rules) {
        (false, Some(text)) => Ok((files, parse_rules(text)?)),
        _ => Err(Fail::usage(USAGE)),
    }
}

/// `{maxFileLines?, maxFunctionLines?, maxNesting?}`; anything else is exit 2.
fn parse_rules(text: &str) -> Result<Rules, Fail> {
    let bad = |why: String| Fail::usage(format!("invalid {RULES_FLAG} JSON: {why}"));
    let value: Value = serde_json::from_str(text).map_err(|err| bad(err.to_string()))?;
    let object = value
        .as_object()
        .ok_or_else(|| bad("expected an object".into()))?;
    let mut rules = Rules::default();
    for (key, value) in object {
        let limit = value
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| bad(format!("{key} must be a whole number")))?;
        match key.as_str() {
            "maxFileLines" => rules.file_lines = Some(limit),
            "maxFunctionLines" => rules.function_lines = Some(limit),
            "maxNesting" => rules.nesting = Some(limit),
            other => return Err(bad(format!("unknown rule {other}"))),
        }
    }
    Ok(rules)
}

fn check_file(ctx: &Ctx, file: &str, rules: &Rules) -> Result<Vec<Finding>, Fail> {
    let report = outline::outline(ctx, &[file.to_owned()])?;
    let path = report.data["file"].as_str().unwrap_or(file).to_owned();
    let text = std::fs::read_to_string(ctx.repo.root.join(&path))
        .map_err(|err| Fail::usage(format!("cannot read {path}: {err}")))?;
    let lines: Vec<&str> = text.lines().collect();
    let mut found = Vec::new();
    if let Some(max) = rules.file_lines.filter(|&max| lines.len() > max) {
        found.push(finding(
            &path,
            1,
            "file-lines",
            "file".into(),
            lines.len(),
            max,
        ));
    }
    let funcs = functions(&report.data["declarations"], &lines);
    found.extend(function_findings(&path, &lines, &funcs, rules));
    Ok(found)
}

fn finding(
    path: &str,
    line: usize,
    rule: &'static str,
    subject: String,
    measured: usize,
    max: usize,
) -> Finding {
    Finding {
        path: path.to_owned(),
        line,
        rule,
        subject,
        measured,
        max,
    }
}

/// The function declarations among `outline`'s declarations.
fn functions(decls: &Value, lines: &[&str]) -> Vec<Func> {
    let empty = Vec::new();
    decls
        .as_array()
        .unwrap_or(&empty)
        .iter()
        .filter_map(|decl| {
            let line = usize::try_from(decl["line"].as_u64()?).ok()?;
            let kind = decl["kind"].as_str()?;
            let source = lines.get(line.checked_sub(1)?)?.trim_start();
            let python_method = kind == "member" && source.contains("def ");
            (FUNCTION_KINDS.contains(&kind) || python_method).then(|| Func {
                name: decl["name"].as_str().unwrap_or_default().to_owned(),
                line,
            })
        })
        .collect()
}

fn function_findings(path: &str, lines: &[&str], funcs: &[Func], rules: &Rules) -> Vec<Finding> {
    let mut found = Vec::new();
    for func in funcs {
        let (end, nesting) = measure(lines, func.line - 1);
        let length = end - (func.line - 1) + 1;
        let subject = |what: &str| format!("function {} {what}", func.name);
        if let Some(max) = rules.function_lines.filter(|&max| length > max) {
            found.push(finding(
                path,
                func.line,
                "function-lines",
                subject("lines"),
                length,
                max,
            ));
        }
        if let Some(max) = rules.nesting.filter(|&max| nesting > max) {
            found.push(finding(
                path,
                func.line,
                "nesting",
                subject("nesting"),
                nesting,
                max,
            ));
        }
    }
    found
}

/// Last line index and deepest nesting of the function declared at line index `start`.
fn measure(lines: &[&str], start: usize) -> (usize, usize) {
    if header_style_is_indent(lines, start) {
        indent_extent(lines, start)
    } else {
        brace_extent(lines, start)
    }
}

/// True when the declaration's header ends in `:` before any `{` or `;`.
fn header_style_is_indent(lines: &[&str], start: usize) -> bool {
    for line in &lines[start..] {
        let trimmed = line.trim_end();
        if trimmed.ends_with(':') {
            return true;
        }
        if trimmed.contains('{') || trimmed.ends_with(';') {
            return false;
        }
    }
    false
}

/// Runs of `{`..`}` from the declaration; nesting is the depth inside the body.
fn brace_extent(lines: &[&str], start: usize) -> (usize, usize) {
    let literal = Regex::new(LITERAL).expect("literal pattern is valid");
    let (mut depth, mut deepest, mut started) = (0usize, 0usize, false);
    for (index, line) in lines.iter().enumerate().skip(start) {
        let code = literal.replace_all(line, "");
        let code = code.split("//").next().unwrap_or_default();
        for ch in code.chars() {
            match ch {
                '{' => (depth, started) = (depth + 1, true),
                '}' => depth = depth.saturating_sub(1),
                _ => {}
            }
            deepest = deepest.max(depth);
        }
        if (started && depth == 0) || (!started && code.trim_end().ends_with(';')) {
            return (index, deepest.saturating_sub(1));
        }
    }
    (lines.len().saturating_sub(1), deepest.saturating_sub(1))
}

/// Body lines are those after the `:` header that are indented deeper than the declaration.
fn indent_extent(lines: &[&str], start: usize) -> (usize, usize) {
    let base = indent_of(lines[start]);
    let header = (start..lines.len())
        .find(|&i| lines[i].trim_end().ends_with(':'))
        .unwrap_or(start);
    let (mut end, mut deepest) = (header, 0);
    let mut stack: Vec<usize> = Vec::new();
    for (index, line) in lines.iter().enumerate().skip(header + 1) {
        if line.trim().is_empty() {
            continue;
        }
        let indent = indent_of(line);
        if indent <= base {
            break;
        }
        end = index;
        deepest = deepest.max(push_level(&mut stack, indent));
    }
    (end, deepest)
}

/// Updates the indent stack for a line; returns the nesting level of that line.
fn push_level(stack: &mut Vec<usize>, indent: usize) -> usize {
    while stack.last().is_some_and(|&top| top > indent) {
        stack.pop();
    }
    if stack.last() != Some(&indent) {
        stack.push(indent);
    }
    stack.len() - 1
}

fn indent_of(line: &str) -> usize {
    line.chars().take_while(|c| c.is_whitespace()).count()
}
