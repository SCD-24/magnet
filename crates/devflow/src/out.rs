use std::fmt;
use std::path::Path;

use serde_json::{json, Value};

pub const BUDGET_CHARS: usize = 10_000;

const FOOTER_RESERVE: usize = 400;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Exit {
    Ok = 0,
    Findings = 1,
    Usage = 2,
    Missing = 3,
}

impl Exit {
    #[must_use]
    pub fn code(self) -> i32 {
        self as i32
    }
}

#[derive(Debug)]
pub struct Fail {
    pub exit: Exit,
    pub message: String,
}

impl Fail {
    pub fn usage(message: impl Into<String>) -> Self {
        Self {
            exit: Exit::Usage,
            message: message.into(),
        }
    }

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

#[derive(Debug, Default)]
pub struct Report {
    pub head: Vec<String>,
    pub items: Vec<String>,
    pub data: Value,
    pub findings: bool,
}

impl Report {
    #[must_use]
    pub fn exit(&self) -> Exit {
        if self.findings {
            Exit::Findings
        } else {
            Exit::Ok
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Page {
    pub limit: Option<usize>,
    pub offset: usize,
}

#[derive(Debug)]
pub struct Spill<'a> {
    pub dir: Result<&'a Path, &'a str>,
    pub command: &'a str,
}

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

fn over_budget(report: &Report, json: bool, note: Option<String>, spill: &Spill) -> String {
    let note = note.unwrap_or_else(|| spill_full(report, json, spill));
    let total = report.head.len() + report.items.len();
    if json {
        let short = json!({ "omitted": total, "fullOutput": note, "overBudget": true });
        return short.to_string() + "\n";
    }
    format!("{total} items left out; full output: {note}\n")
}
