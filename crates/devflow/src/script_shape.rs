//! `devflow script` takes one simple command made of plain words. Anything the
//! shell would read as more than that is refused rather than bound.

use crate::out::Report;

const COMPOUND: &str = "compound_command: split this into separate checks, one command per check; \
     put the steps in a script file the check names";
const SYNTAX: &str =
    "shell_syntax: use plain words only; put the command in a script file the check names";

/// The refusal for a command that is not one simple command; `None` when it is.
pub fn refusal(command: &str) -> Option<Report> {
    let message = match scan(command) {
        Some(Reason::Compound) => COMPOUND,
        Some(Reason::Syntax) => SYNTAX,
        None => return None,
    };
    Some(reasoned(message))
}

/// An exit-1 report with head `script unresolved` and the reason line, no data.
pub fn reasoned(reason: &str) -> Report {
    Report {
        head: vec!["script unresolved".to_string(), reason.to_string()],
        findings: true,
        ..Report::default()
    }
}

/// Why a command is not a plain simple command.
enum Reason {
    /// A control operator: `&&`, `||`, `;`, `|`, `&` or a newline.
    Compound,
    /// Any other character the shell gives a meaning, or an unterminated quote.
    Syntax,
}

/// The first reason found scanning left to right; `None` when every character
/// outside quotes is a plain one and every quote closes.
fn scan(command: &str) -> Option<Reason> {
    let mut quote: Option<char> = None;
    for ch in command.chars() {
        quote = match quote {
            Some(open) if ch == open => None,
            Some(open) if quoted_ok(open, ch) => Some(open),
            Some(_) => return Some(Reason::Syntax),
            None if ch == '\'' || ch == '"' => Some(ch),
            None => match bare(ch) {
                Some(reason) => return Some(reason),
                None => None,
            },
        };
    }
    quote.map(|_| Reason::Syntax)
}

/// The reason a character outside quotes is refused; `None` for a plain one.
fn bare(ch: char) -> Option<Reason> {
    match ch {
        '&' | '|' | ';' | '\n' => Some(Reason::Compound),
        c if c.is_ascii_alphanumeric() || " \t_./:=,@%+-".contains(c) => None,
        _ => Some(Reason::Syntax),
    }
}

/// Whether a character may sit inside the open quote. Single quotes hold
/// anything but NUL and a newline; double quotes also refuse what expands.
fn quoted_ok(open: char, ch: char) -> bool {
    match open {
        '\'' => !matches!(ch, '\0' | '\n'),
        _ => !matches!(ch, '\0' | '\n' | '$' | '`' | '\\'),
    }
}
