//! `devflow script -- <command>`: the script a check command would run, resolved
//! from the files at the repo root. Nothing is executed.
//!
//! The script hash is an integrity check on the text the user saw, not a
//! sandbox: the VM sandbox is the boundary. Only the text of the first command's
//! script is bound, never what that script calls or loads. A command whose first
//! word is not an allowed form (see `script_class`) is refused, and so is a script
//! whose text is empty; a command that names no script is kind `none`,
//! `bound: false`, and labelled UNBOUND.

use serde_json::json;
use sha2::{Digest, Sha256};

use crate::cli::Ctx;
use crate::out::{Fail, Report};
use crate::script_class::{classify, Form};
use crate::script_resolve::{self as resolve, Resolved};

/// Most characters of the command after `--` (the daemon's cap).
const COMMAND_MAX: usize = 1000;

/// Most bytes of a resolved text.
pub(crate) const TEXT_MAX: usize = 16_384;

/// Head line of a command that binds no script text.
const UNBOUND: &str = "none UNBOUND: no script text is bound to this command";

/// Reason line for a bound script whose text is empty: nothing would be hashed.
const EMPTY: &str = "empty script";

/// Why no script is reported; all exit 1.
#[derive(Debug)]
pub(crate) enum Refusal {
    /// The resolved text is over the size limit or is not UTF-8.
    TooBig,
    /// The named script, target, recipe or file cannot be read.
    Unresolved,
    /// The command is not an allowed form; the reason line says why.
    Reason(&'static str),
}

/// Resolves the command after `--` and reports its kind, name and script.
pub fn run(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let command = command_text(args)?;
    if let Some(report) = crate::script_shape::refusal(&command) {
        return Ok(report);
    }
    let resolved = match resolve(&ctx.repo.root, &command) {
        Ok(found) if found.text.len() <= TEXT_MAX => found,
        Ok(_) | Err(Refusal::TooBig) => return Ok(refused("script too large or not text")),
        Err(Refusal::Unresolved) => return Ok(refused("script unresolved")),
        Err(Refusal::Reason(reason)) => return Ok(crate::script_shape::reasoned(reason)),
    };
    let bound = resolved.kind != "none";
    if bound && resolved.text.is_empty() {
        return Ok(crate::script_shape::reasoned(EMPTY));
    }
    let head = if bound {
        format!("{} {}", resolved.kind, resolved.name)
    } else {
        UNBOUND.to_string()
    };
    Ok(Report {
        head: vec![head.trim_end().to_string()],
        items: resolved.text.lines().map(str::to_string).collect(),
        data: json!({
            "bound": bound,
            "kind": resolved.kind,
            "name": resolved.name,
            "text": resolved.text,
            "sha256": hex::encode(Sha256::digest(resolved.text.as_bytes())),
        }),
        findings: false,
    })
}

/// An exit-1 report with `head` and no data.
fn refused(head: &str) -> Report {
    Report {
        head: vec![head.to_string()],
        findings: true,
        ..Report::default()
    }
}

/// The words after `--`, joined by one space; usage error when empty or too long.
fn command_text(args: &[String]) -> Result<String, Fail> {
    let at = args
        .iter()
        .position(|arg| arg == "--")
        .ok_or_else(|| Fail::usage("script needs a command after --"))?;
    let command = args[at + 1..].join(" ");
    if command.trim().is_empty() {
        return Err(Fail::usage("script needs a command after --"));
    }
    if command.chars().count() > COMMAND_MAX {
        return Err(Fail::usage(format!(
            "script command is over {COMMAND_MAX} characters"
        )));
    }
    Ok(command)
}

fn resolve(root: &std::path::Path, command: &str) -> Result<Resolved, Refusal> {
    let words = first_command(command);
    match classify(&words)? {
        Form::Package { ran } => resolve::package_script(root, &words, ran),
        Form::Install => Ok(resolve::install(root, &words)),
        Form::Recipe(kind) => resolve::recipe(root, &words, kind),
        Form::File(at) => resolve::script_file(root, &words[at]),
        Form::Unbound => Ok(Resolved::none()),
    }
}

/// The words of the first simple command: cut at the first unquoted `&&`, `||`,
/// `;` or `|`, quotes removed.
fn first_command(command: &str) -> Vec<String> {
    let (mut words, mut word) = (Vec::new(), String::new());
    let (mut quote, mut open) = (None, false);
    for ch in command.chars() {
        match (quote, ch) {
            (Some(q), c) if c == q => quote = None,
            (None, '\'' | '"') => (quote, open) = (Some(ch), true),
            (None, ';' | '|' | '&') => break,
            (None, c) if c.is_whitespace() => flush(&mut words, &mut word, &mut open),
            (_, c) => word.push(c),
        }
    }
    flush(&mut words, &mut word, &mut open);
    words
}

fn flush(words: &mut Vec<String>, word: &mut String, open: &mut bool) {
    if *open || !word.is_empty() {
        words.push(std::mem::take(word));
    }
    *open = false;
}
