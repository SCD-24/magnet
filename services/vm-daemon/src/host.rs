//! The host seam: every privileged side effect of the daemon (creating users, directories,
//! systemd units) is one [`Cmd`] run through a [`Host`]. Commands are argv vectors, never shell
//! strings, so nothing an agent id or path contains can be interpreted by a shell.

// Test double: its mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]

use std::collections::HashMap;
use std::fmt;
use std::process::Stdio;
use std::sync::Mutex;

use async_trait::async_trait;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

/// One command to run as root on the VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cmd {
    /// Executable (resolved through the daemon's PATH).
    pub program: String,
    /// Arguments, passed verbatim.
    pub args: Vec<String>,
    /// Bytes written to the command's stdin, if any.
    pub stdin: Option<String>,
}

impl Cmd {
    /// A command with no stdin.
    pub fn new<S: Into<String>>(program: &str, args: impl IntoIterator<Item = S>) -> Self {
        Self {
            program: program.to_string(),
            args: args.into_iter().map(Into::into).collect(),
            stdin: None,
        }
    }

    /// Sets the command's stdin.
    #[must_use]
    pub fn with_stdin(mut self, stdin: &str) -> Self {
        self.stdin = Some(stdin.to_string());
        self
    }

    /// The command as one line, for logs and test assertions.
    #[must_use]
    pub fn line(&self) -> String {
        std::iter::once(self.program.as_str())
            .chain(self.args.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

/// What a command printed and how it exited.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Output {
    /// Exit status; `-1` when killed by a signal.
    pub status: i32,
    /// Captured stdout.
    pub stdout: String,
}

impl Output {
    /// Whether the command exited 0.
    #[must_use]
    pub fn ok(&self) -> bool {
        self.status == 0
    }
}

/// A command could not be run at all (not: it exited non-zero).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostError(pub String);

impl fmt::Display for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "host error: {}", self.0)
    }
}

impl std::error::Error for HostError {}

/// Runs commands and answers filesystem questions for the daemon.
#[async_trait]
pub trait Host: Send + Sync {
    /// Runs `cmd` to completion.
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError>;
    /// Whether `path` exists (symlinks are not followed).
    fn exists(&self, path: &str) -> bool;
}

/// The real host: spawns processes. The daemon must run as root for this to be useful.
#[derive(Debug, Default)]
pub struct SystemHost;

#[async_trait]
impl Host for SystemHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        let mut child = Command::new(&cmd.program)
            .args(&cmd.args)
            .stdin(if cmd.stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| HostError(format!("spawn {}: {e}", cmd.program)))?;
        if let (Some(input), Some(mut stdin)) = (&cmd.stdin, child.stdin.take()) {
            stdin
                .write_all(input.as_bytes())
                .await
                .map_err(|e| HostError(format!("write stdin of {}: {e}", cmd.program)))?;
        }
        let out = child
            .wait_with_output()
            .await
            .map_err(|e| HostError(format!("wait {}: {e}", cmd.program)))?;
        Ok(Output {
            status: out.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        })
    }

    fn exists(&self, path: &str) -> bool {
        std::fs::symlink_metadata(path).is_ok()
    }
}

/// A host that records commands and answers from a script; used by tests.
#[derive(Debug, Default)]
pub struct FakeHost {
    calls: Mutex<Vec<Cmd>>,
    /// `command line prefix -> (status, stdout)`; the longest matching prefix wins.
    replies: Mutex<HashMap<String, (i32, String)>>,
    paths: Mutex<Vec<String>>,
}

impl FakeHost {
    /// A host where every command succeeds with empty output and no path exists.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Makes commands whose line starts with `prefix` return `status` and `stdout`.
    pub fn reply(&self, prefix: &str, status: i32, stdout: &str) {
        self.replies
            .lock()
            .unwrap()
            .insert(prefix.to_string(), (status, stdout.to_string()));
    }

    /// Declares that `path` exists.
    pub fn add_path(&self, path: &str) {
        self.paths.lock().unwrap().push(path.to_string());
    }

    /// Every command run so far, as lines.
    #[must_use]
    pub fn lines(&self) -> Vec<String> {
        self.calls.lock().unwrap().iter().map(Cmd::line).collect()
    }

    /// Every command run so far.
    #[must_use]
    pub fn calls(&self) -> Vec<Cmd> {
        self.calls.lock().unwrap().clone()
    }
}

#[async_trait]
impl Host for FakeHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        self.calls.lock().unwrap().push(cmd.clone());
        let line = cmd.line();
        let replies = self.replies.lock().unwrap();
        let best = replies
            .iter()
            .filter(|(prefix, _)| line.starts_with(prefix.as_str()))
            .max_by_key(|(prefix, _)| prefix.len());
        Ok(best.map_or(
            Output {
                status: 0,
                stdout: String::new(),
            },
            |(_, (status, stdout))| Output {
                status: *status,
                stdout: stdout.clone(),
            },
        ))
    }

    fn exists(&self, path: &str) -> bool {
        self.paths.lock().unwrap().iter().any(|p| p == path)
    }
}
