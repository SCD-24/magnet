use futures_util::{stream, StreamExt, TryStreamExt};
use regex::{Regex, RegexBuilder};
use serde_json::{json, Value};

use super::fail::{backend, Fail};
use super::parse::{scope_list, shown, Search};
use super::{FileActions, MAX_FETCH_BYTES, MAX_READ_CHARS};
use crate::shared::{Caller, ObjectStore, SharedFile};

pub const DEFAULT_RESULTS: usize = 50;
pub const MAX_GLOB_RESULTS: usize = 200;
pub const MAX_GREP_RESULTS: usize = 100;
pub const MAX_SCANNED: usize = 2_000;
pub const MAX_GREP_FILES: usize = 200;
pub const GREP_FETCH_CONCURRENCY: usize = 8;
pub const MAX_LINE_CHARS: usize = 200;
const SNIFF_BYTES: usize = 8 * 1024;
const SCAN_PAGE: usize = 500;
const PATTERN_SIZE_LIMIT: usize = 1024 * 1024;
const INVALID_PATTERN: &str = "invalid_pattern";

fn compiled(pattern: &str, ignore_case: bool) -> Result<Regex, Fail> {
    RegexBuilder::new(pattern)
        .case_insensitive(ignore_case)
        .size_limit(PATTERN_SIZE_LIMIT)
        .dfa_size_limit(PATTERN_SIZE_LIMIT)
        .build()
        .map_err(|_| Fail::Expected(INVALID_PATTERN))
}

pub(super) fn glob_regex(glob: &str) -> String {
    let mut out = String::from("^");
    let mut rest = glob;
    while let Some(c) = rest.chars().next() {
        let (piece, used) = if rest.starts_with("**/") {
            ("(?:.*/)?".to_string(), 3)
        } else if rest.starts_with("**") {
            (".*".to_string(), 2)
        } else {
            match c {
                '*' => ("[^/]*".to_string(), 1),
                '?' => ("[^/]".to_string(), 1),
                _ => (regex::escape(&c.to_string()), c.len_utf8()),
            }
        };
        out.push_str(&piece);
        rest = &rest[used..];
    }
    out.push('$');
    out
}

fn folder(path: &str) -> String {
    if path.is_empty() || path.ends_with('/') {
        path.to_string()
    } else {
        format!("{path}/")
    }
}

fn text_of(bytes: Vec<u8>) -> Option<String> {
    let head = &bytes[..bytes.len().min(SNIFF_BYTES)];
    if head.contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn cut_note(cut: usize, what: &str) -> String {
    format!("[{cut} more {what}not shown]")
}

fn rendered(mut lines: Vec<String>, total: usize, what: &str, scanned: usize) -> Value {
    let mut chars: usize = lines.iter().map(|l| l.chars().count() + 1).sum();
    loop {
        let cut = total.saturating_sub(lines.len());
        let size = match cut {
            0 => chars.saturating_sub(1),
            _ => chars + cut_note(cut, what).chars().count(),
        };
        let Some(last) = lines.last().filter(|_| size > MAX_READ_CHARS) else {
            break;
        };
        chars -= last.chars().count() + 1;
        lines.pop();
    }
    let cut = total.saturating_sub(lines.len());
    if cut > 0 {
        lines.push(cut_note(cut, what));
    }
    json!({ "text": lines.join("\n"), "scanned": scanned })
}

fn matching(re: &Regex, path: &str, text: &str, max: usize) -> (Vec<String>, usize) {
    let mut found = Vec::new();
    let mut total = 0;
    for (i, line) in text.lines().enumerate().filter(|(_, l)| re.is_match(l)) {
        total += 1;
        if found.len() < max {
            let shown: String = line.chars().take(MAX_LINE_CHARS).collect();
            found.push(format!("{path}:{}: {shown}", i + 1));
        }
    }
    (found, total)
}

impl FileActions {
    async fn scanned(
        &self,
        caller: &Caller,
        path: &str,
    ) -> Result<(Vec<SharedFile>, String, bool), Fail> {
        let (prefix, shared) = scope_list(&caller.agent_id, &folder(path))?;
        self.guard_root(caller, shared).await?;
        let mut rows: Vec<SharedFile> = Vec::new();
        while rows.len() < MAX_SCANNED {
            let want = SCAN_PAGE.min(MAX_SCANNED - rows.len());
            let after = rows.last().map(|f| f.path.clone());
            let limit = i64::try_from(want).unwrap_or(i64::MAX);
            let page = self
                .listed_files(&caller.user_id, &prefix, after.as_deref(), limit)
                .await?;
            let done = page.len() < want;
            rows.extend(page);
            if done {
                break;
            }
        }
        Ok((rows, prefix, shared))
    }

    pub(super) async fn glob(&self, caller: &Caller, search: &Search) -> Result<Value, Fail> {
        let re = compiled(&glob_regex(&search.pattern), false)?;
        let (rows, prefix, shared) = self.scanned(caller, &search.path).await?;
        let hits: Vec<&SharedFile> = rows
            .iter()
            .filter(|f| re.is_match(f.path.strip_prefix(&prefix).unwrap_or(&f.path)))
            .collect();
        let lines = hits
            .iter()
            .take(search.max_results)
            .map(|f| shown(&caller.agent_id, shared, &f.path))
            .collect();
        Ok(rendered(lines, hits.len(), "", rows.len()))
    }

    pub(super) async fn grep(
        &self,
        objects: &dyn ObjectStore,
        caller: &Caller,
        search: &Search,
    ) -> Result<Value, Fail> {
        let re = compiled(&search.pattern, search.ignore_case)?;
        let (rows, _, shared) = self.scanned(caller, &search.path).await?;
        let fetch_limit = i64::try_from(MAX_FETCH_BYTES).unwrap_or(i64::MAX);
        let candidates = rows.iter().filter(|f| f.size_bytes <= fetch_limit);
        let files: Vec<&SharedFile> = candidates.take(MAX_GREP_FILES).collect();
        let fetches: Vec<_> = files
            .iter()
            .map(|file| self.fetched_text(objects, file))
            .collect();
        let mut texts = stream::iter(fetches).buffered(GREP_FETCH_CONCURRENCY);
        let (mut lines, mut total) = (Vec::new(), 0);
        for file in &files {
            let Some(text) = texts.try_next().await?.flatten() else {
                continue;
            };
            let path = shown(&caller.agent_id, shared, &file.path);
            let left = search.max_results - lines.len();
            let (found, n) = matching(&re, &path, &text, left);
            lines.extend(found);
            total += n;
        }
        Ok(rendered(lines, total, "matches ", rows.len()))
    }

    async fn fetched_text(
        &self,
        objects: &dyn ObjectStore,
        file: &SharedFile,
    ) -> Result<Option<String>, Fail> {
        let bytes = objects
            .get_object(&file.object_key, MAX_FETCH_BYTES, self.clock.now_secs())
            .await
            .map_err(backend)?;
        Ok(bytes.and_then(text_of))
    }
}
