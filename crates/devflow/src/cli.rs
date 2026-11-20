//! Hand-written argument parsing, the command table and dispatch.

use std::path::PathBuf;

use crate::out::{self, Fail, Page, Spill};
use crate::repo::Repo;
use crate::{
    changes, ci_lint, doctor, git, map, outline, script, search, secrets, standards, test_dups,
    worktrees,
};

/// Every command of the contract, one per line.
pub const COMMANDS: &[&str] = &[
    "doctor",
    "map",
    "find",
    "tests-for",
    "impact",
    "outline",
    "symbol",
    "git",
    "worktrees",
    "secrets",
    "standards",
    "ci-lint",
    "test-dups",
    "script",
    "changes",
];

/// Commands that accept `--machine`.
const MACHINE_COMMANDS: &[&str] = &["script", "changes", "secrets"];

/// Commands that also run on a bare repository named by `--repo`.
const BARE_COMMANDS: &[&str] = &["changes", "secrets"];

/// What every command receives besides its own arguments.
#[derive(Debug)]
pub struct Ctx {
    /// The repo from `--repo`, or the git root of the current folder.
    pub repo: Repo,
    /// `--json` was given.
    pub json: bool,
    /// `--machine` was given: one object with the whole `data`, no cap.
    pub machine: bool,
    /// `--limit` and `--offset`.
    pub page: Page,
}

/// The command line split into the common flags and the command's own arguments.
#[derive(Debug, Default)]
struct Parsed {
    command: Option<String>,
    repo: Option<PathBuf>,
    json: bool,
    machine: bool,
    help: bool,
    page: Page,
    rest: Vec<String>,
}

/// Runs devflow on the arguments after the program name; returns the exit code.
#[must_use]
pub fn run(args: &[String]) -> i32 {
    match execute(args) {
        Ok(code) => code,
        Err(fail) => {
            eprintln!("{fail}");
            fail.exit.code()
        }
    }
}

fn execute(args: &[String]) -> Result<i32, Fail> {
    let parsed = parse(args)?;
    if parsed.help {
        print!("{}", help());
        return Ok(out::Exit::Ok.code());
    }
    let name = parsed.command.ok_or_else(|| Fail::usage(help()))?;
    if !COMMANDS.contains(&name.as_str()) {
        return Err(Fail::usage(format!("unknown command: {name}\n{}", help())));
    }
    let explicit = parsed.repo.is_some();
    let start = match parsed.repo {
        Some(path) => path,
        None => std::env::current_dir().map_err(|err| Fail::usage(err.to_string()))?,
    };
    if parsed.machine && !MACHINE_COMMANDS.contains(&name.as_str()) {
        return Err(Fail::usage(format!("--machine is not accepted by {name}")));
    }
    let repo = if explicit && BARE_COMMANDS.contains(&name.as_str()) {
        Repo::bare(&start).or_else(|_| Repo::discover(&start))?
    } else {
        match Repo::discover(&start) {
            Err(_) if name == "script" && explicit => Repo::plain(&start)?,
            found => found?,
        }
    };
    let ctx = Ctx {
        repo,
        json: parsed.json,
        machine: parsed.machine,
        page: parsed.page,
    };
    let report = dispatch(&name, &ctx, &parsed.rest)?;
    if ctx.machine {
        print!("{}", out::render_machine(&report));
        return Ok(report.exit().code());
    }
    let logs = ctx.repo.logs_dir();
    let dir = match &logs {
        Ok(path) => Ok(path.as_path()),
        Err(fail) => Err(fail.message.as_str()),
    };
    print!(
        "{}",
        out::render(
            &report,
            ctx.page,
            ctx.json,
            &Spill {
                dir,
                command: &name
            }
        )
    );
    Ok(report.exit().code())
}

fn dispatch(name: &str, ctx: &Ctx, args: &[String]) -> Result<out::Report, Fail> {
    match name {
        "doctor" => doctor::run(ctx, args),
        "map" => map::run(ctx, args),
        "find" => search::find(ctx, args),
        "tests-for" => search::tests_for(ctx, args),
        "impact" => search::impact(ctx, args),
        "outline" => outline::outline(ctx, args),
        "symbol" => outline::symbol(ctx, args),
        "git" => git::cli(ctx, args),
        "worktrees" => worktrees::run(ctx, args),
        "secrets" => secrets::run(ctx, args),
        "standards" => standards::run(ctx, args),
        "ci-lint" => ci_lint::run(ctx, args),
        "test-dups" => test_dups::run(ctx, args),
        "script" => script::run(ctx, args),
        "changes" => changes::run(ctx, args),
        other => Err(Fail::usage(format!("unknown command: {other}"))),
    }
}

/// Takes the common flags anywhere before `--`; everything else, in order, is the
/// command's own (the first bare word is the command name).
fn parse(args: &[String]) -> Result<Parsed, Fail> {
    let mut parsed = Parsed::default();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--" => {
                parsed.rest.push(arg.clone());
                parsed.rest.extend(rest.by_ref().cloned());
            }
            "--json" => parsed.json = true,
            "--machine" => parsed.machine = true,
            "--help" | "-h" => parsed.help = true,
            "--repo" => parsed.repo = Some(value(&mut rest, arg)?.into()),
            "--limit" => parsed.page.limit = Some(number(&mut rest, arg)?),
            "--offset" => parsed.page.offset = number(&mut rest, arg)?,
            _ if parsed.command.is_none() && !arg.starts_with('-') => {
                parsed.command = Some(arg.clone());
            }
            _ => parsed.rest.push(arg.clone()),
        }
    }
    Ok(parsed)
}

fn value<'a>(rest: &mut impl Iterator<Item = &'a String>, flag: &str) -> Result<&'a String, Fail> {
    rest.next()
        .ok_or_else(|| Fail::usage(format!("{flag} needs a value")))
}

fn number<'a>(rest: &mut impl Iterator<Item = &'a String>, flag: &str) -> Result<usize, Fail> {
    let text = value(rest, flag)?;
    text.parse()
        .map_err(|_| Fail::usage(format!("{flag} needs a whole number, got {text}")))
}

fn help() -> String {
    let mut text = String::from(
        "usage: devflow <command> [--repo <path>] [--json] [--machine] [--limit <n>] [--offset <n>] [args...]\n\
         commands:\n",
    );
    for command in COMMANDS {
        text.push_str("  ");
        text.push_str(command);
        text.push('\n');
    }
    text
}
