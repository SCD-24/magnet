use crate::out::Report;

const COMPOUND: &str = "compound_command: split this into separate checks, one command per check; \
     put the steps in a script file the check names";
const SYNTAX: &str =
    "shell_syntax: use plain words only; put the command in a script file the check names";

pub fn refusal(command: &str) -> Option<Report> {
    let message = match scan(command) {
        Some(Reason::Compound) => COMPOUND,
        Some(Reason::Syntax) => SYNTAX,
        None => return None,
    };
    Some(reasoned(message))
}

pub fn reasoned(reason: &str) -> Report {
    Report {
        head: vec!["script unresolved".to_string(), reason.to_string()],
        findings: true,
        ..Report::default()
    }
}

enum Reason {
    Compound,
    Syntax,
}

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

fn bare(ch: char) -> Option<Reason> {
    match ch {
        '&' | '|' | ';' | '\n' => Some(Reason::Compound),
        c if c.is_ascii_alphanumeric() || " \t_./:=,@%+-".contains(c) => None,
        _ => Some(Reason::Syntax),
    }
}

fn quoted_ok(open: char, ch: char) -> bool {
    match open {
        '\'' => !matches!(ch, '\0' | '\n'),
        _ => !matches!(ch, '\0' | '\n' | '$' | '`' | '\\'),
    }
}
