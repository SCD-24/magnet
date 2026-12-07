//! `edit`: replace one exact string in a text file, scoped like `write` (the agents' write scope:
//! the agent's own folder, or `/rooms/<room_id>/` of a room it is a member of).
//!
//! The file is read whole (at most [`MAX_WRITE_BYTES`]) and must hold `old_string` exactly
//! once; the new content then goes through the same write as `write`, with the read version
//! (or the caller's `expected_version`) as compare-and-swap, so an edit is stored, audited and
//! fed to the change feed like a write. A string found nowhere answers [`EDIT_NOT_FOUND`] with
//! the lines around the closest match; one found more than once answers [`EDIT_AMBIGUOUS`] with
//! where it occurs.

use std::collections::HashMap;

use serde_json::{json, Value};

use super::fail::{backend, Fail};
use super::parse::Edit;
use super::text::text_of;
use super::write_scope::scope_refused;
use super::{FileActions, MAX_WRITE_BYTES};
use crate::shared::{Caller, ObjectStore, SharedError, SharedFile};

/// Error code: `old_string` does not occur in the file.
pub const EDIT_NOT_FOUND: &str = "edit_not_found";
/// Error code: `old_string` occurs more than once in the file.
pub const EDIT_AMBIGUOUS: &str = "edit_ambiguous";
/// Lines shown before and after the closest line of an [`EDIT_NOT_FOUND`] snippet.
const SNIPPET_CONTEXT: usize = 1;
/// Most lines of an [`EDIT_NOT_FOUND`] snippet.
const SNIPPET_LINES: usize = 2 * SNIPPET_CONTEXT + 1;
/// Most line numbers an [`EDIT_AMBIGUOUS`] result lists.
pub const MAX_AMBIGUOUS_LINES: usize = 5;
/// Most changed lines a successful edit returns.
pub const MAX_EDIT_LINES: usize = 20;
/// Most characters of each line an edit result shows.
pub const MAX_EDIT_LINE_CHARS: usize = 200;

/// The first [`MAX_EDIT_LINE_CHARS`] characters of `line`.
fn clipped(line: &str) -> String {
    line.chars().take(MAX_EDIT_LINE_CHARS).collect()
}

/// The 1-based line of byte offset `at` in `text`.
fn line_of(text: &str, at: usize) -> usize {
    text[..at].matches('\n').count() + 1
}

/// The characters of `line` with its whitespace collapsed: each word followed by one space.
fn collapsed(line: &str) -> impl Iterator<Item = char> + '_ {
    line.split_whitespace()
        .flat_map(|w| w.chars().chain(std::iter::once(' ')))
}

/// A sliding window of lines compared with a target by the characters they share.
struct Window {
    want: HashMap<char, usize>,
    want_len: usize,
    have: HashMap<char, usize>,
    len: usize,
    shared: usize,
}

impl Window {
    fn new(target: &[&str]) -> Self {
        let mut want = HashMap::new();
        let mut want_len = 0;
        for c in target.iter().flat_map(|l| collapsed(l)) {
            *want.entry(c).or_default() += 1;
            want_len += 1;
        }
        Self {
            want,
            want_len,
            have: HashMap::new(),
            len: 0,
            shared: 0,
        }
    }

    fn wanted(&self, c: char) -> usize {
        self.want.get(&c).copied().unwrap_or(0)
    }

    fn add(&mut self, line: &str) {
        for c in collapsed(line) {
            let want = self.wanted(c);
            let have = self.have.entry(c).or_default();
            if *have < want {
                self.shared += 1;
            }
            *have += 1;
            self.len += 1;
        }
    }

    fn remove(&mut self, line: &str) {
        for c in collapsed(line) {
            let want = self.wanted(c);
            let have = self.have.entry(c).or_default();
            if *have <= want {
                self.shared -= 1;
            }
            *have -= 1;
            self.len -= 1;
        }
    }
}

/// The 0-based first line of the run of `lines` (as many as `old` has) sharing the highest
/// ratio of characters with `old` after collapsing whitespace; the earliest on a tie.
fn closest(lines: &[&str], old: &str) -> usize {
    let target: Vec<&str> = old.lines().collect();
    let span = target.len().max(1);
    let mut w = Window::new(&target);
    let (mut best, mut best_shared, mut best_den) = (0, 0, 1);
    for (i, line) in lines.iter().enumerate() {
        w.add(line);
        if i >= span {
            w.remove(lines[i - span]);
        }
        let den = w.len + w.want_len;
        // shared / den > best_shared / best_den, without division.
        if den > 0 && w.shared * best_den > best_shared * den {
            (best, best_shared, best_den) = ((i + 1).saturating_sub(span), w.shared, den);
        }
    }
    best
}

/// The [`EDIT_NOT_FOUND`] result: the closest line and up to [`SNIPPET_LINES`] around it.
fn not_found(text: &str, old: &str) -> Value {
    let lines: Vec<&str> = text.lines().collect();
    if lines.is_empty() {
        let message = "old_string not found: the file is empty";
        return json!({ "error": EDIT_NOT_FOUND, "message": message });
    }
    let at = closest(&lines, old);
    let snippet: Vec<String> = lines
        .iter()
        .enumerate()
        .skip(at.saturating_sub(SNIPPET_CONTEXT))
        .take(SNIPPET_LINES)
        .map(|(i, l)| format!("{}: {}", i + 1, clipped(l)))
        .collect();
    let message = format!(
        "old_string not found; closest match at line {}:\n{}",
        at + 1,
        snippet.join("\n")
    );
    json!({ "error": EDIT_NOT_FOUND, "line": at + 1, "message": message })
}

/// The [`EDIT_AMBIGUOUS`] result for the match offsets `found`.
fn ambiguous(text: &str, found: &[usize]) -> Value {
    let lines: Vec<usize> = found
        .iter()
        .take(MAX_AMBIGUOUS_LINES)
        .map(|&at| line_of(text, at))
        .collect();
    let message = format!(
        "old_string occurs {} times; make it unique by including more surrounding text",
        found.len()
    );
    json!({ "error": EDIT_AMBIGUOUS, "count": found.len(), "lines": lines, "message": message })
}

/// The byte offsets of every occurrence of `old` in `text`, overlapping ones included.
fn occurrences(text: &str, old: &str) -> Vec<usize> {
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(i) = text[from..].find(old) {
        let at = from + i;
        found.push(at);
        // Resume one character later, so an occurrence overlapping this one is found too.
        from = at + text[at..].chars().next().map_or(1, char::len_utf8);
    }
    found
}

/// The byte offset of the only occurrence of `old` in `text`, or the error result.
fn located(text: &str, old: &str) -> Result<usize, Value> {
    let found = occurrences(text, old);
    match found.as_slice() {
        [at] => Ok(*at),
        [] => Err(not_found(text, old)),
        many => Err(ambiguous(text, many)),
    }
}

/// Adds the changed line range of `new_text` (replacement `new_string` at byte `at`) and up to
/// [`MAX_EDIT_LINES`] of its lines to the write result `done`.
fn with_changes(mut done: Value, new_text: &str, at: usize, new_string: &str) -> Value {
    let start = line_of(new_text, at);
    // A final `\n` ends the last changed line rather than starting another.
    let body = new_string.strip_suffix('\n').unwrap_or(new_string);
    let end = start + body.matches('\n').count();
    let lines: Vec<String> = new_text
        .lines()
        .skip(start - 1)
        .take((end - start + 1).min(MAX_EDIT_LINES))
        .map(clipped)
        .collect();
    done["start_line"] = json!(start);
    done["end_line"] = json!(end);
    done["lines"] = json!(lines);
    done
}

impl FileActions {
    /// `files@1:edit`: replaces the only occurrence of `old_string` and writes the result with
    /// compare-and-swap on the read version (or the caller's `expected_version`).
    pub(super) async fn edit(
        &self,
        objects: &dyn ObjectStore,
        caller: &Caller,
        edit: &Edit,
    ) -> Result<Value, Fail> {
        let Some((full, shared)) = self.guard_write(caller, &edit.path).await? else {
            return Ok(scope_refused(&caller.agent_id));
        };
        let (file, text) = self.editable(objects, caller, &full).await?;
        if edit.expected_version.is_some_and(|v| v != file.version) {
            return Err(SharedError::VersionConflict.into());
        }
        let at = match located(&text, &edit.old_string) {
            Ok(at) => at,
            Err(miss) => return Ok(miss),
        };
        let rest = &text[at + edit.old_string.len()..];
        let new_text = format!("{}{}{rest}", &text[..at], edit.new_string);
        let done = self
            .write(
                objects,
                caller,
                (&full, shared),
                &new_text,
                Some(file.version),
            )
            .await?;
        Ok(with_changes(done, &new_text, at, &edit.new_string))
    }

    /// The stored file at `full` and its text: `not_found`, `too_large` over
    /// [`MAX_WRITE_BYTES`], or `not_text`.
    async fn editable(
        &self,
        objects: &dyn ObjectStore,
        caller: &Caller,
        full: &str,
    ) -> Result<(SharedFile, String), Fail> {
        let file = self
            .files
            .get(&caller.user_id, full)
            .await?
            .ok_or("not_found")?;
        if file.size_bytes > i64::try_from(MAX_WRITE_BYTES).unwrap_or(i64::MAX) {
            return Err("too_large".into());
        }
        let bytes = objects
            .get_object(&file.object_key, MAX_WRITE_BYTES, self.clock.now_secs())
            .await
            .map_err(backend)?
            .ok_or(Fail::Consumed(SharedError::ObjectMissing))?;
        let text = text_of(&file.content_type, bytes).ok_or("not_text")?;
        Ok((file, text))
    }
}
