//! The allowed forms of a `devflow script` command, read from its first word: a
//! package runner, make or just with a script, target or recipe; a bare
//! interpreter given exactly one script file; a relative path to a script file
//! with plain words; or a known tool, which binds nothing. Every other first word is refused. Tool words below
//! are data, like the manifest table in `map.rs`.

use crate::script::Refusal;

/// Reason line for a `NAME=value` word before the command.
const ENV: &str = "env_assignment: put the command in a script file the check names";

/// Reason line for an option or a `NAME=value` word after a runner.
const OPTION: &str = "option_or_assignment: put the command in a script file the check names";

/// Reason line for a first word or runner command that is not an allowed form.
const UNKNOWN: &str = "unknown_command: put the command in a script file the check names, \
or use a known runner";

/// Package runners that run a script from package.json.
const PACKAGE_RUNNERS: &[&str] = &["npm", "pnpm", "yarn", "bun"];

/// Runner words that come before the script name.
const RUN_WORDS: &[&str] = &["run", "run-script"];

/// Install-type runner commands: any plain words and options are allowed, and
/// nothing is bound unless package.json has a script of that exact name.
const INSTALLS: &[&str] = &["install", "i", "ci", "add", "rebuild", "rb"];

/// Script names a runner runs without a run word (never `restart`, which runs
/// several scripts); any other name needs one,
/// as the runner may run its own command of that name instead.
const BARE_SCRIPTS: &[&str] = &["test", "start", "stop"];

/// The bun test runner and bundler: bun commands, not script names, so nothing is bound.
const BUN_BUILTINS: &[&str] = &["test", "build"];

/// Interpreters that take exactly one script file; `python3.N` and `python2.N`
/// also count.
const INTERPRETERS: &[&str] = &[
    "sh", "bash", "dash", "zsh", "python", "python3", "node", "nodejs",
];

/// Build and test tools accepted with any plain words; nothing is bound for them.
/// One string per tool.
const TOOLS: &[&str] = &[
    "cargo",
    "go",
    "pytest",
    "vitest",
    "jest",
    "tsc",
    "eslint",
    "prettier",
    "rustc",
    "rustfmt",
    "clippy-driver",
    "ruff",
    "mypy",
    "buf",
    "tofu",
];

/// What the command's words name.
#[derive(Debug)]
pub(crate) enum Form {
    /// A package script; `ran` when a run word comes before its name.
    Package { ran: bool },
    /// An install-type runner command, bound only when a script has its name.
    Install,
    /// A make target or just recipe; the kind is `make` or `just`.
    Recipe(&'static str),
    /// A script file named by the word at this index.
    File(usize),
    /// A known tool or bun builtin: nothing is bound.
    Unbound,
}

/// The form of a command's words, or why it is refused.
pub(crate) fn classify(words: &[String]) -> Result<Form, Refusal> {
    let Some(first) = words.first().map(String::as_str) else {
        return Err(Refusal::Unresolved);
    };
    if first.contains('=') {
        return Err(Refusal::Reason(ENV));
    }
    if first.contains('/') {
        return path(first, &words[1..]);
    }
    if is_interpreter(first) {
        return interpreter(&words[1..]);
    }
    match first {
        "make" => recipe(&words[1..], "make"),
        "just" => recipe(&words[1..], "just"),
        runner if PACKAGE_RUNNERS.contains(&runner) => package(runner, &words[1..]),
        tool if TOOLS.contains(&tool) => Ok(Form::Unbound),
        _ => Err(Refusal::Reason(UNKNOWN)),
    }
}

/// True for an interpreter basename, `python3.12` and `python2.7` included.
fn is_interpreter(base: &str) -> bool {
    let versioned = ["python3.", "python2."].iter().any(|prefix| {
        base.strip_prefix(prefix)
            .is_some_and(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit()))
    });
    versioned || INTERPRETERS.contains(&base)
}

/// A path first word. An absolute path is refused, and so is a relative one
/// named like an interpreter, since its arguments would go unhashed; any other
/// relative path is the script file, followed by plain words that are not options.
fn path(first: &str, args: &[String]) -> Result<Form, Refusal> {
    let base = first.rsplit('/').next().unwrap_or(first);
    if first.starts_with('/') {
        return Err(Refusal::Reason(UNKNOWN));
    }
    if is_interpreter(base) || base.starts_with("python") || base.starts_with("node") {
        return Err(Refusal::Unresolved);
    }
    if args.iter().any(|word| word.starts_with('-')) {
        return Err(Refusal::Reason(OPTION));
    }
    Ok(Form::File(0))
}

/// Exactly one argument that is not an option: the script file.
fn interpreter(args: &[String]) -> Result<Form, Refusal> {
    match args {
        [path] if !path.starts_with('-') => Ok(Form::File(1)),
        _ => Err(Refusal::Unresolved),
    }
}

/// True when a word after a runner is an option or a `NAME=value` assignment.
fn option_or_assignment(word: &str) -> bool {
    word.starts_with('-') || word.contains('=')
}

/// `make [target]` or `just [recipe]`.
fn recipe(args: &[String], kind: &'static str) -> Result<Form, Refusal> {
    if args.iter().any(|word| option_or_assignment(word)) {
        return Err(Refusal::Reason(OPTION));
    }
    if args.len() > 1 {
        return Err(Refusal::Unresolved);
    }
    Ok(Form::Recipe(kind))
}

/// `<runner> run|run-script <script> [plain words]`, `<runner> test|start|stop
/// [plain words]` (npm and pnpm also `t` and `tst`), an install-type command or
/// a bun builtin. Any other name without a run word is refused.
fn package(runner: &str, args: &[String]) -> Result<Form, Refusal> {
    let Some(command) = args.first().map(String::as_str) else {
        return Err(Refusal::Unresolved);
    };
    if INSTALLS.contains(&command) {
        return Ok(Form::Install);
    }
    if runner == "bun" && BUN_BUILTINS.contains(&command) {
        return Ok(Form::Unbound);
    }
    if args.iter().any(|word| option_or_assignment(word)) {
        return Err(Refusal::Reason(OPTION));
    }
    if RUN_WORDS.contains(&command) {
        return if args.len() < 2 {
            Err(Refusal::Unresolved)
        } else {
            Ok(Form::Package { ran: true })
        };
    }
    let alias = matches!(runner, "npm" | "pnpm") && matches!(command, "t" | "tst");
    if alias || BARE_SCRIPTS.contains(&command) {
        Ok(Form::Package { ran: false })
    } else {
        Err(Refusal::Unresolved)
    }
}
