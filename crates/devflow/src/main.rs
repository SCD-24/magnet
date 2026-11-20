//! devflow: a command-line helper to understand and inspect a git repository.
//!
//! Exit codes: 0 ok, 1 findings were reported, 2 wrong usage, 3 a prerequisite is missing.

mod changes;
mod ci_lint;
mod cli;
mod doctor;
mod git;
mod map;
mod out;
mod outline;
mod repo;
mod script;
mod script_class;
mod script_resolve;
mod script_shape;
mod search;
mod secrets;
mod standards;
mod test_dups;
mod worktrees;

fn main() {
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    std::process::exit(cli::run(&args));
}
