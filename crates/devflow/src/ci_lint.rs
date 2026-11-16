//! `devflow ci-lint`: CI workflow settings that cost time.
//!
//! Workflow files are read as text with a small line-based reading of YAML: only
//! indentation, `key:` headers and command values are understood.

use std::collections::{HashMap, HashSet};
use std::fs;

use serde_json::json;

use crate::cli::Ctx;
use crate::git;
use crate::out::{Fail, Report};

const USAGE: &str = "usage: devflow ci-lint";
const NO_FILES: &str = "no CI files found";
const WORKFLOWS_DIR: &str = ".github/workflows/";
const GITLAB_FILE: &str = ".gitlab-ci.yml";
const CIRCLE_FILE: &str = ".circleci/config.yml";
const JOBS_KEY: &str = "jobs:";
const TEST_WORD: &str = "test";

/// Keys whose value (or indented block) is shell commands.
const COMMAND_KEYS: &[&str] = &["run", "command", "script", "before_script", "after_script"];

/// A whole-file setting: finding when none of the tokens appears.
struct Setting {
    rule: &'static str,
    tokens: &'static [&'static str],
    why: &'static str,
}

const SETTINGS: &[Setting] = &[
    Setting {
        rule: "no-cache",
        tokens: &[
            "actions/cache",
            "rust-cache",
            "cache:",
            "save_cache",
            "restore_cache",
        ],
        why: "every run downloads and rebuilds dependencies from scratch",
    },
    Setting {
        rule: "no-concurrency",
        tokens: &[
            "concurrency:",
            "interruptible:",
            "auto_cancel",
            "auto-cancel",
        ],
        why: "superseded runs keep using runners and delay the newest run",
    },
    Setting {
        rule: "no-path-filter",
        tokens: &["paths:", "paths-ignore:", "changes:", "path-filtering"],
        why: "changes that touch no code still start the full pipeline",
    },
];

/// Tokens that bound a job's run time.
const TIMEOUT_TOKENS: &[&str] = &["timeout-minutes:", "timeout:", "no_output_timeout:"];

const NO_TIMEOUT_WHY: &str = "a hung test holds a runner until the platform default limit";
const DUPLICATE_WHY: &str = "the same work is paid for twice on every run";

/// One non-blank, non-comment line of a workflow file.
struct Line {
    no: usize,
    indent: usize,
    text: String,
}

/// A job: its header line and the lines it owns (`start..end` into the lines).
struct Job {
    name: String,
    start: usize,
    end: usize,
}

/// One thing that costs time, at a file and line.
struct Finding {
    file: String,
    line: usize,
    rule: &'static str,
    why: String,
}

/// `devflow ci-lint`.
pub fn run(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    if !args.is_empty() {
        return Err(Fail::usage(USAGE));
    }
    let files = ci_files(&ctx.repo.root)?;
    if files.is_empty() {
        return Ok(Report {
            head: vec![NO_FILES.to_owned()],
            ..Report::default()
        });
    }
    let mut findings = Vec::new();
    for file in &files {
        let text = fs::read_to_string(ctx.repo.root.join(file)).unwrap_or_default();
        findings.extend(lint(file, &text));
    }
    Ok(report(files.len(), &findings))
}

fn report(files: usize, findings: &[Finding]) -> Report {
    let data: Vec<_> = findings
        .iter()
        .map(|f| json!({ "file": f.file, "line": f.line, "rule": f.rule, "why": f.why }))
        .collect();
    Report {
        head: vec![format!("{files} CI files, {} findings", findings.len())],
        items: findings
            .iter()
            .map(|f| format!("{}:{}: {}: {}", f.file, f.line, f.rule, f.why))
            .collect(),
        data: json!({ "findings": data }),
        findings: !findings.is_empty(),
    }
}

fn ci_files(root: &std::path::Path) -> Result<Vec<String>, Fail> {
    let out = git::run(root, &["ls-files", "-z"])?;
    if !out.success() {
        return Err(Fail::usage(format!("git ls-files failed: {}", out.stderr)));
    }
    let mut files: Vec<String> = out
        .stdout
        .split('\0')
        .filter(|path| is_ci_path(path))
        .map(str::to_owned)
        .collect();
    files.sort();
    Ok(files)
}

fn is_ci_path(path: &str) -> bool {
    let yaml = std::path::Path::new(path)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("yml") || ext.eq_ignore_ascii_case("yaml"));
    (path.starts_with(WORKFLOWS_DIR) && yaml) || path == GITLAB_FILE || path == CIRCLE_FILE
}

fn lint(file: &str, text: &str) -> Vec<Finding> {
    let lines = parse(text);
    let jobs = jobs(&lines);
    let mut found = settings(file, &lines);
    found.extend(duplicates(file, &lines, &jobs));
    found.extend(timeouts(file, &lines, &jobs));
    found.sort_by(|a, b| (a.line, a.rule).cmp(&(b.line, b.rule)));
    found
}

fn parse(text: &str) -> Vec<Line> {
    let mut lines = Vec::new();
    for (index, raw) in text.lines().enumerate() {
        let trimmed = raw.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        lines.push(Line {
            no: index + 1,
            indent: raw.len() - trimmed.len(),
            text: trimmed.trim_end().to_owned(),
        });
    }
    lines
}

/// Whole-file settings; each finding sits on the `jobs:` line, else the first line.
fn settings(file: &str, lines: &[Line]) -> Vec<Finding> {
    let anchor = lines
        .iter()
        .find(|line| line.indent == 0 && line.text == JOBS_KEY)
        .or(lines.first())
        .map_or(1, |line| line.no);
    SETTINGS
        .iter()
        .filter(|setting| !has_any(lines, setting.tokens))
        .map(|setting| Finding {
            file: file.to_owned(),
            line: anchor,
            rule: setting.rule,
            why: setting.why.to_owned(),
        })
        .collect()
}

fn has_any(lines: &[Line], tokens: &[&str]) -> bool {
    lines
        .iter()
        .any(|line| tokens.iter().any(|token| line.text.contains(token)))
}

fn is_header(line: &Line) -> bool {
    line.text.ends_with(':') && !line.text.starts_with("- ")
}

/// Jobs sit one level under a top-level `jobs:`, or at the top level when there is none.
fn jobs(lines: &[Line]) -> Vec<Job> {
    let section = lines
        .iter()
        .position(|line| line.indent == 0 && line.text == JOBS_KEY);
    let first = section.map_or(0, |at| at + 1);
    let indent = section.map_or(0, |at| lines.get(at + 1).map_or(0, |l| l.indent));
    let mut jobs = Vec::new();
    for (at, line) in lines.iter().enumerate().skip(first) {
        if section.is_some() && line.indent == 0 {
            break;
        }
        if line.indent == indent && is_header(line) {
            jobs.push(Job {
                name: line.text.trim_end_matches(':').to_owned(),
                start: at,
                end: job_end(lines, at),
            });
        }
    }
    jobs
}

fn job_end(lines: &[Line], at: usize) -> usize {
    let indent = lines[at].indent;
    (at + 1..lines.len())
        .find(|&next| lines[next].indent <= indent)
        .unwrap_or(lines.len())
}

/// The shell commands of one job as (file line, whitespace-collapsed command).
fn commands(lines: &[Line], job: &Job) -> Vec<(usize, String)> {
    let mut found = Vec::new();
    for at in job.start + 1..job.end {
        let item = lines[at].text.trim_start_matches("- ");
        let Some((key, value)) = item.split_once(':') else {
            continue;
        };
        if !COMMAND_KEYS.contains(&key) {
            continue;
        }
        let value = value.trim();
        if value.is_empty() && !key.ends_with("script") {
            continue;
        }
        if value.is_empty() || value.starts_with(['|', '>']) {
            found.extend(block(lines, at, job.end));
        } else {
            found.push((lines[at].no, collapse(value)));
        }
    }
    found
}

/// The lines indented deeper than the header at `at`, before `end`.
fn block(lines: &[Line], at: usize, end: usize) -> Vec<(usize, String)> {
    lines[at + 1..end]
        .iter()
        .take_while(|line| line.indent > lines[at].indent)
        .map(|line| (line.no, collapse(line.text.trim_start_matches("- "))))
        .collect()
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A command already run by an earlier job is reported on the later job's line.
fn duplicates(file: &str, lines: &[Line], jobs: &[Job]) -> Vec<Finding> {
    let mut first: HashMap<String, &str> = HashMap::new();
    let mut found = Vec::new();
    for job in jobs {
        let mut reported = HashSet::new();
        for (no, command) in commands(lines, job) {
            let earlier = first
                .get(&command)
                .copied()
                .filter(|name| *name != job.name);
            if let Some(earlier) = earlier.filter(|_| reported.insert(command.clone())) {
                found.push(Finding {
                    file: file.to_owned(),
                    line: no,
                    rule: "duplicate-command",
                    why: format!("{DUPLICATE_WHY}: `{command}` also runs in job {earlier}"),
                });
            }
            first.entry(command).or_insert(&job.name);
        }
    }
    found
}

fn timeouts(file: &str, lines: &[Line], jobs: &[Job]) -> Vec<Finding> {
    jobs.iter()
        .filter(|job| is_test_job(lines, job))
        .filter(|job| !has_any(&lines[job.start..job.end], TIMEOUT_TOKENS))
        .map(|job| Finding {
            file: file.to_owned(),
            line: lines[job.start].no,
            rule: "no-timeout",
            why: format!("test job {} has no timeout: {NO_TIMEOUT_WHY}", job.name),
        })
        .collect()
}

fn is_test_job(lines: &[Line], job: &Job) -> bool {
    job.name.to_lowercase().contains(TEST_WORD)
        || commands(lines, job)
            .iter()
            .any(|(_, command)| command.to_lowercase().contains(TEST_WORD))
}
