//! Command output: plain text or `--json`, the stdout budget, `--limit`/`--offset`
//! paging, the spill of cut output to the logs folder, and the error type.

use std::fmt;
use std::path::Path;

use serde_json::{json, Value};

/// Most characters a command writes to stdout.
pub const BUDGET_CHARS: usize = 10_000;

/// Characters kept free under the budget for the line that says what was cut.
const FOOTER_RESERVE: usize = 400;

/// Process exit codes of the contract.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Exit {
    /// Everything went fine.
    Ok = 0,
    /// The command reported findings.
    Findings = 1,
    /// Wrong usage.
    Usage = 2,
    /// A prerequisite is missing.
    Missing = 3,
}

impl Exit {
    /// The numeric process exit code.
    #[must_use]
    pub fn code(self) -> i32 {
        self as i32
    }
}

/// A failure that ends the command: a message for stderr and its exit code.
#[derive(Debug)]
pub struct Fail {
    /// Exit code the process ends with.
    pub exit: Exit,
    /// Text printed to stderr.
    pub message: String,
}

impl Fail {
    /// Wrong usage (exit 2).
    pub fn usage(message: impl Into<String>) -> Self {
        Self {
            exit: Exit::Usage,
            message: message.into(),
        }
    }

    /// A missing prerequisite (exit 3).
    pub fn missing(message: impl Into<String>) -> Self {
        Self {
            exit: Exit::Missing,
            message: message.into(),
        }
    }
}

impl fmt::Display for Fail {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

/// What a command produced, before paging and the budget are applied.
#[derive(Debug, Default)]
pub struct Report {
    /// Lines printed before the items; never paged.
    pub head: Vec<String>,
    /// The list-shaped part: paged by `--limit`/`--offset` and cut by the budget.
    pub items: Vec<String>,
    /// Extra machine-readable data, shown under `data` with `--json`.
    pub data: Value,
    /// True when the command reported findings (exit 1).
    pub findings: bool,
}

impl Report {
    /// The exit code this report ends the process with.
    #[must_use]
    pub fn exit(&self) -> Exit {
        if self.findings {
            Exit::Findings
        } else {
            Exit::Ok
        }
    }
}

/// Paging asked for with `--limit` and `--offset`.
#[derive(Clone, Copy, Debug, Default)]
pub struct Page {
    /// Most items to show; `None` shows all that fit.
    pub limit: Option<usize>,
    /// Items to skip first.
    pub offset: usize,
}

/// Where cut output is written in full.
#[derive(Debug)]
pub struct Spill<'a> {
    /// The repo's logs folder, or why it is unknown.
    pub dir: Result<&'a Path, &'a str>,
    /// Command name; the file is `<dir>/<command>.txt`.
    pub command: &'a str,
}

/// Renders a report for stdout, spilling the full output when anything is left out.
#[must_use]
pub fn render(report: &Report, page: Page, json: bool, spill: &Spill) -> String {
    let paged = paged(&report.items, page);
    let room = BUDGET_CHARS - FOOTER_RESERVE;
    let kept = if json {
        json_fit(report, paged, room)
    } else {
        plain_fit(&report.head, paged, room)
    };
    let omitted = report.items.len().saturating_sub(page.offset) - kept;
    let note = (omitted > 0).then(|| spill_full(report, json, spill));
    let text = if json {
        json_value(report, &paged[..kept], omitted, note.as_deref()).to_string() + "\n"
    } else {
        plain_text(&report.head, &paged[..kept], omitted, note.as_deref())
    };
    if chars(&text) <= BUDGET_CHARS {
        return text;
    }
    over_budget(report, json, note, spill)
}

/// The `--machine` form: one object with the whole `data`, no page, no spill, no cap.
#[must_use]
pub fn render_machine(report: &Report) -> String {
    json!({
        "head": report.head,
        "data": report.data,
        "exit": report.exit().code(),
    })
    .to_string()
        + "\n"
}

fn paged(items: &[String], page: Page) -> &[String] {
    let start = page.offset.min(items.len());
    let end = page.limit.map_or(items.len(), |limit| {
        start.saturating_add(limit).min(items.len())
    });
    &items[start..end]
}

fn chars(text: &str) -> usize {
    text.chars().count()
}

fn plain_fit(head: &[String], paged: &[String], room: usize) -> usize {
    let mut used: usize = head.iter().map(|line| chars(line) + 1).sum();
    let mut kept = 0;
    for item in paged {
        used += chars(item) + 1;
        if used > room {
            break;
        }
        kept += 1;
    }
    kept
}

fn json_fit(report: &Report, paged: &[String], room: usize) -> usize {
    let mut used = chars(&json_value(report, &[], 0, None).to_string());
    let mut kept = 0;
    for item in paged {
        used += chars(&Value::from(item.as_str()).to_string()) + 1;
        if used > room {
            break;
        }
        kept += 1;
    }
    kept
}

fn json_value(report: &Report, items: &[String], omitted: usize, note: Option<&str>) -> Value {
    json!({
        "head": report.head,
        "items": items,
        "total": report.items.len(),
        "omitted": omitted,
        "fullOutput": note,
        "data": report.data,
    })
}

fn plain_text(head: &[String], items: &[String], omitted: usize, note: Option<&str>) -> String {
    let mut text = String::new();
    for line in head.iter().chain(items) {
        text.push_str(line);
        text.push('\n');
    }
    if let Some(note) = note {
        text = format!("{text}{omitted} items left out; full output: {note}\n");
    }
    text
}

/// Writes the whole report to the logs folder; returns the path or why it failed.
fn spill_full(report: &Report, json: bool, spill: &Spill) -> String {
    let full = if json {
        json_value(report, &report.items, 0, None).to_string() + "\n"
    } else {
        plain_text(&report.head, &report.items, 0, None)
    };
    let dir = match spill.dir {
        Ok(dir) => dir,
        Err(why) => return format!("not written ({why})"),
    };
    let path = dir.join(format!("{}.txt", spill.command));
    let written = std::fs::create_dir_all(dir).and_then(|()| std::fs::write(&path, full));
    match written {
        Ok(()) => path.display().to_string(),
        Err(err) => format!("not written ({err})"),
    }
}

/// Head or data alone exceed the budget: print only where the full output went.
fn over_budget(report: &Report, json: bool, note: Option<String>, spill: &Spill) -> String {
    let note = note.unwrap_or_else(|| spill_full(report, json, spill));
    let total = report.head.len() + report.items.len();
    if json {
        let short = json!({ "omitted": total, "fullOutput": note, "overBudget": true });
        return short.to_string() + "\n";
    }
    format!("{total} items left out; full output: {note}\n")
}
