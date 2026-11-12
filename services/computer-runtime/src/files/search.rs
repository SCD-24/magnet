//! `grep` and `glob`: search the files under a folder instead of reading them whole.
//!
//! Both scope `path` as `list` scopes its prefix (a leading `/` addresses the shared root, under
//! the same live settings gate) and treat it as a folder. They scan at most [`MAX_SCANNED`]
//! entries of it; `glob` matches each path relative to the folder, `grep` searches the lines of
//! the text files among them. Either answers `{"text", "scanned"}`: one result per line, a final
//! line saying how many more were cut, at most [`MAX_READ_CHARS`] characters in all.

use futures_util::{stream, StreamExt, TryStreamExt};
use regex::{Regex, RegexBuilder};
use serde_json::{json, Value};

use super::fail::{backend, Fail};
use super::parse::{scope_list, shown, Search};
use super::{FileActions, MAX_FETCH_BYTES, MAX_READ_CHARS};
use crate::shared::{Caller, ObjectStore, SharedFile};

/// Results returned when a call gives no `max_results`.
pub const DEFAULT_RESULTS: usize = 50;
/// Most paths one `glob` returns.
pub const MAX_GLOB_RESULTS: usize = 200;
/// Most matching lines one `grep` returns.
pub const MAX_GREP_RESULTS: usize = 100;
/// Most listed entries one search scans.
pub const MAX_SCANNED: usize = 2_000;
/// Most files one `grep` fetches.
pub const MAX_GREP_FILES: usize = 200;
/// Most objects one `grep` fetches at once; results are still taken in scan order.
pub const GREP_FETCH_CONCURRENCY: usize = 8;
/// Most characters of a matching line a `grep` result shows.
pub const MAX_LINE_CHARS: usize = 200;
/// Leading bytes in which a NUL marks a file as binary.
const SNIFF_BYTES: usize = 8 * 1024;
/// Rows fetched per list page while scanning.
const SCAN_PAGE: usize = 500;
/// Most bytes a compiled pattern may take.
const PATTERN_SIZE_LIMIT: usize = 1024 * 1024;
/// Error code: the pattern does not compile.
const INVALID_PATTERN: &str = "invalid_pattern";

/// A compiled pattern, or [`INVALID_PATTERN`].
fn compiled(pattern: &str, ignore_case: bool) -> Result<Regex, Fail> {
    RegexBuilder::new(pattern)
        .case_insensitive(ignore_case)
        .size_limit(PATTERN_SIZE_LIMIT)
        .dfa_size_limit(PATTERN_SIZE_LIMIT)
        .build()
        .map_err(|_| Fail::Expected(INVALID_PATTERN))
}

/// The anchored regex of a glob: `**` crosses folders (`**/` also matches no folder), `*`
/// matches within one folder, `?` one character other than `/`; anything else is literal.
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

/// `path` as a folder prefix: empty, or ending with `/`.
fn folder(path: &str) -> String {
    if path.is_empty() || path.ends_with('/') {
        path.to_string()
    } else {
        format!("{path}/")
    }
}

/// The text of a file's bytes: valid UTF-8 with no NUL in its first [`SNIFF_BYTES`].
fn text_of(bytes: Vec<u8>) -> Option<String> {
    let head = &bytes[..bytes.len().min(SNIFF_BYTES)];
    if head.contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

/// The final line of a result that leaves `cut` results not shown.
fn cut_note(cut: usize, what: &str) -> String {
    format!("[{cut} more {what}not shown]")
}

/// `lines` (all `total` results, of which `lines` are the first) as one text of at most
/// [`MAX_READ_CHARS`] characters: whole trailing lines are dropped until the rest fits with a
/// final `[N more <what> not shown]` line counting every result not shown.
fn rendered(mut lines: Vec<String>, total: usize, what: &str, scanned: usize) -> Value {
    // Characters of `lines`, each counted with the `\n` that follows it.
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

/// The first `max` lines of `text` matching `re`, as `path:line_no: text`, and how many match.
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
    /// Up to [`MAX_SCANNED`] files under the scoped folder of `path`, uploads left out, with
    /// that folder and whether it is on the shared root.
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

    /// `files@1:glob`: the scanned paths whose path relative to the folder matches the glob.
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

    /// `files@1:grep`: the matching lines of the first [`MAX_GREP_FILES`] scanned text files;
    /// files over [`MAX_FETCH_BYTES`], binary files and missing objects are skipped.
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
        // Built before streaming: a stream that maps through a closure is not `Send` here.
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

    /// The text of `file`'s object; `None` when it is missing or not text.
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
