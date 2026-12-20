use crate::script::Refusal;

const ENV: &str = "env_assignment: put the command in a script file the check names";

const OPTION: &str = "option_or_assignment: put the command in a script file the check names";

const UNKNOWN: &str = "unknown_command: put the command in a script file the check names, \
or use a known runner";

const PACKAGE_RUNNERS: &[&str] = &["npm", "pnpm", "yarn", "bun"];

const RUN_WORDS: &[&str] = &["run", "run-script"];

const INSTALLS: &[&str] = &["install", "i", "ci", "add", "rebuild", "rb"];

const BARE_SCRIPTS: &[&str] = &["test", "start", "stop"];

const BUN_BUILTINS: &[&str] = &["test", "build"];

const INTERPRETERS: &[&str] = &[
    "sh", "bash", "dash", "zsh", "python", "python3", "node", "nodejs",
];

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

#[derive(Debug)]
pub(crate) enum Form {
    Package { ran: bool },
    Install,
    Recipe(&'static str),
    File(usize),
    Unbound,
}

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

fn is_interpreter(base: &str) -> bool {
    let versioned = ["python3.", "python2."].iter().any(|prefix| {
        base.strip_prefix(prefix)
            .is_some_and(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit()))
    });
    versioned || INTERPRETERS.contains(&base)
}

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

fn interpreter(args: &[String]) -> Result<Form, Refusal> {
    match args {
        [path] if !path.starts_with('-') => Ok(Form::File(1)),
        _ => Err(Refusal::Unresolved),
    }
}

fn option_or_assignment(word: &str) -> bool {
    word.starts_with('-') || word.contains('=')
}

fn recipe(args: &[String], kind: &'static str) -> Result<Form, Refusal> {
    if args.iter().any(|word| option_or_assignment(word)) {
        return Err(Refusal::Reason(OPTION));
    }
    if args.len() > 1 {
        return Err(Refusal::Unresolved);
    }
    Ok(Form::Recipe(kind))
}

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
