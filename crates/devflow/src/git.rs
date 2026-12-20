use std::ffi::OsStr;
use std::io::ErrorKind;
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::json;

use crate::cli::Ctx;
use crate::out::{Fail, Report};

pub const MISSING_GIT: &str = "git is not available on this computer";

pub const NETWORK_REFUSED: &str = "use plain git for network operations";

pub const REFUSED: &[&str] = &["clone", "fetch", "pull", "push", "remote", "submodule"];

const HARDENING: &[&str] = &[
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=",
    "-c",
    "core.pager=cat",
    "-c",
    "core.editor=true",
    "-c",
    "protocol.file.allow=user",
    "-c",
    "submodule.recurse=false",
    "-c",
    "commit.gpgSign=false",
];

const VALUE_OPTIONS: &[&str] = &[
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--config-env",
];

#[derive(Debug)]
pub struct GitOutput {
    pub status: i32,
    pub stdout: String,
    pub stderr: String,
}

impl GitOutput {
    #[must_use]
    pub fn success(&self) -> bool {
        self.status == 0
    }
}

pub fn run<S: AsRef<OsStr>>(repo: &Path, args: &[S]) -> Result<GitOutput, Fail> {
    run_env(repo, &[], args)
}

pub fn run_env<S: AsRef<OsStr>>(
    repo: &Path,
    env: &[(&str, &str)],
    args: &[S],
) -> Result<GitOutput, Fail> {
    let output = Command::new("git")
        .envs(env.iter().copied())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .arg("-C")
        .arg(repo)
        .args(HARDENING)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|err| match err.kind() {
            ErrorKind::NotFound => Fail::missing(MISSING_GIT),
            _ => Fail::missing(format!("{MISSING_GIT}: {err}")),
        })?;
    Ok(GitOutput {
        status: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

pub fn cli(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let git_args = match args.split_first() {
        Some((separator, rest)) if separator == "--" => rest,
        _ => return Err(Fail::usage("usage: devflow git -- <args...>")),
    };
    if subcommand(git_args).is_some_and(|sub| REFUSED.contains(&sub)) {
        return Err(Fail::usage(NETWORK_REFUSED));
    }
    let output = run(&ctx.repo.root, git_args)?;
    eprint!("{}", output.stderr);
    Ok(Report {
        head: Vec::new(),
        items: output.stdout.lines().map(str::to_owned).collect(),
        data: json!({ "status": output.status }),
        findings: !output.success(),
    })
}

fn subcommand(args: &[String]) -> Option<&str> {
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if VALUE_OPTIONS.contains(&arg.as_str()) {
            rest.next();
        } else if !arg.starts_with('-') {
            return Some(arg);
        }
    }
    None
}
