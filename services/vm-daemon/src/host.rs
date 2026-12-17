//! The host seam: every privileged side effect of the daemon (creating users, directories,
//! systemd units) is one [`Cmd`] run through a [`Host`]. Commands are argv vectors, never shell
//! strings, so nothing an agent id or path contains can be interpreted by a shell.

// Test double: its mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]

use std::collections::HashMap;
use std::fmt;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::entropy::EntropyAdded;

/// How long the output of a killed command is still drained before what was read is returned.
const KILLED_DRAIN_GRACE: Duration = Duration::from_secs(1);
/// Size of one read from a captured stream.
const READ_CHUNK: usize = 8_192;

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

/// Bounds of [`Host::run_limited`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Wall-clock time after which the command's whole process group is killed.
    pub timeout: Duration,
    /// Bytes of stdout kept; the rest is read and dropped.
    pub max_stdout: usize,
    /// Bytes of stderr kept; the rest is read and dropped.
    pub max_stderr: usize,
}

/// What a bounded command printed (raw bytes, each stream cut at its cap) and how it ended.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Limited {
    /// Exit status; `None` when killed by a signal (including at the timeout).
    pub status: Option<i32>,
    /// Captured stdout, at most `max_stdout` bytes.
    pub stdout: Vec<u8>,
    /// Captured stderr, at most `max_stderr` bytes.
    pub stderr: Vec<u8>,
    /// Whether stdout was longer than its cap.
    pub stdout_truncated: bool,
    /// Whether stderr was longer than its cap.
    pub stderr_truncated: bool,
    /// Whether the command was killed at the timeout.
    pub timed_out: bool,
}

/// The first `max` bytes of `bytes`, and whether anything was cut.
#[must_use]
pub fn keep(bytes: &[u8], max: usize) -> (Vec<u8>, bool) {
    (bytes[..bytes.len().min(max)].to_vec(), bytes.len() > max)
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
    /// Runs `cmd` in its own process group with stdout and stderr captured as bytes up to their
    /// caps; at the timeout the whole group is killed and what was captured is returned.
    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError>;
    /// Whether `path` exists (symlinks are not followed).
    fn exists(&self, path: &str) -> bool;
    /// The VM's `CLOCK_REALTIME`, in nanoseconds since the Unix epoch.
    fn realtime_nanos(&self) -> i64 {
        crate::clock::system_realtime_nanos()
    }
    /// Sets the VM's `CLOCK_REALTIME` to `nanos` since the Unix epoch. Only [`SystemHost`] can.
    fn set_realtime_nanos(&self, _nanos: i64) -> Result<(), HostError> {
        Err(HostError("this host cannot set the clock".into()))
    }
    /// Adds `seed` to the VM's kernel entropy pool and asks it to reseed. Only [`SystemHost`] can.
    fn add_entropy(&self, _seed: &[u8]) -> Result<EntropyAdded, HostError> {
        Err(HostError("this host cannot add entropy".into()))
    }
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

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        let mut child = Command::new(&cmd.program)
            .args(&cmd.args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| HostError(format!("spawn {}: {e}", cmd.program)))?;
        let group = child.id().and_then(|id| i32::try_from(id).ok());
        let out = tokio::spawn(read_capped(child.stdout.take(), limits.max_stdout));
        let err = tokio::spawn(read_capped(child.stderr.take(), limits.max_stderr));
        let waited = tokio::time::timeout(limits.timeout, child.wait()).await;
        let timed_out = waited.is_err();
        let status = if let Ok(status) = waited {
            status
        } else {
            if let Some(pgid) = group {
                // SAFETY: killpg only sends a signal; the group is the child's own.
                unsafe { libc::killpg(pgid, libc::SIGKILL) };
            }
            child.wait().await
        }
        .map_err(|e| HostError(format!("wait {}: {e}", cmd.program)))?;
        let drained = |task: tokio::task::JoinHandle<(Vec<u8>, bool)>| async move {
            let abort = task.abort_handle();
            let read = tokio::time::timeout(KILLED_DRAIN_GRACE, task).await;
            abort.abort();
            read.ok().and_then(Result::ok).unwrap_or_default()
        };
        let ((stdout, stdout_truncated), (stderr, stderr_truncated)) =
            tokio::join!(drained(out), drained(err));
        Ok(Limited {
            status: status.code(),
            stdout,
            stderr,
            stdout_truncated,
            stderr_truncated,
            timed_out,
        })
    }

    fn exists(&self, path: &str) -> bool {
        std::fs::symlink_metadata(path).is_ok()
    }

    fn set_realtime_nanos(&self, nanos: i64) -> Result<(), HostError> {
        crate::clock::set_system_realtime(nanos)
    }

    fn add_entropy(&self, seed: &[u8]) -> Result<EntropyAdded, HostError> {
        crate::entropy::add_system_entropy(seed)
    }
}

/// Reads `stream` to its end, keeping the first `max` bytes; returns them and whether more came.
async fn read_capped(stream: Option<impl AsyncRead + Unpin>, max: usize) -> (Vec<u8>, bool) {
    let Some(mut stream) = stream else {
        return (Vec::new(), false);
    };
    let (mut kept, mut truncated) = (Vec::new(), false);
    let mut buf = vec![0; READ_CHUNK];
    while let Ok(n) = stream.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let room = max.saturating_sub(kept.len());
        kept.extend_from_slice(&buf[..n.min(room)]);
        truncated |= n > room;
    }
    (kept, truncated)
}

/// The scripted answer of [`FakeHost`] to a bounded command, before its caps apply.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LimitedReply {
    /// Exit status (ignored when `hangs`).
    pub status: i32,
    /// Everything the command prints on stdout.
    pub stdout: Vec<u8>,
    /// Everything the command prints on stderr.
    pub stderr: Vec<u8>,
    /// The command never exits on its own, so it runs into the timeout.
    pub hangs: bool,
}

/// A host that records commands and answers from a script; used by tests.
#[derive(Debug, Default)]
pub struct FakeHost {
    calls: Mutex<Vec<Cmd>>,
    /// `command line prefix -> (status, stdout)`; the longest matching prefix wins.
    replies: Mutex<HashMap<String, (i32, String)>>,
    /// Like `replies`, for [`Host::run_limited`].
    limited_replies: Mutex<HashMap<String, LimitedReply>>,
    /// The limits of every bounded command run so far.
    limits: Mutex<Vec<Limits>>,
    paths: Mutex<Vec<String>>,
    /// The fake `CLOCK_REALTIME`; `None` reads the real one.
    clock: Mutex<Option<i64>>,
    /// Every clock set so far, in nanoseconds since the Unix epoch.
    clock_sets: Mutex<Vec<i64>>,
    /// Every seed added to the entropy pool so far.
    seeds: Mutex<Vec<Vec<u8>>>,
    /// Whether the fake pool refuses seeds.
    entropy_refused: Mutex<bool>,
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

    /// Makes bounded commands whose line starts with `prefix` answer `reply` (capped as asked).
    pub fn reply_limited(&self, prefix: &str, reply: LimitedReply) {
        self.limited_replies
            .lock()
            .unwrap()
            .insert(prefix.to_string(), reply);
    }

    /// The limits of every bounded command run so far.
    #[must_use]
    pub fn limits(&self) -> Vec<Limits> {
        self.limits.lock().unwrap().clone()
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

    /// Makes the fake clock read `nanos` since the Unix epoch.
    pub fn set_clock(&self, nanos: i64) {
        *self.clock.lock().unwrap() = Some(nanos);
    }

    /// Every [`Host::set_realtime_nanos`] so far, in order.
    #[must_use]
    pub fn clock_sets(&self) -> Vec<i64> {
        self.clock_sets.lock().unwrap().clone()
    }

    /// Every seed [`Host::add_entropy`] took so far, in order.
    #[must_use]
    pub fn seeds(&self) -> Vec<Vec<u8>> {
        self.seeds.lock().unwrap().clone()
    }

    /// Makes [`Host::add_entropy`] fail (or work again).
    pub fn refuse_entropy(&self, refuse: bool) {
        *self.entropy_refused.lock().unwrap() = refuse;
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

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        self.calls.lock().unwrap().push(cmd.clone());
        self.limits.lock().unwrap().push(*limits);
        let line = cmd.line();
        let replies = self.limited_replies.lock().unwrap();
        let reply = replies
            .iter()
            .filter(|(prefix, _)| line.starts_with(prefix.as_str()))
            .max_by_key(|(prefix, _)| prefix.len())
            .map_or_default(|(_, r)| r.clone());
        let (stdout, stdout_truncated) = keep(&reply.stdout, limits.max_stdout);
        let (stderr, stderr_truncated) = keep(&reply.stderr, limits.max_stderr);
        Ok(Limited {
            status: (!reply.hangs).then_some(reply.status),
            stdout,
            stderr,
            stdout_truncated,
            stderr_truncated,
            timed_out: reply.hangs,
        })
    }

    fn exists(&self, path: &str) -> bool {
        self.paths.lock().unwrap().iter().any(|p| p == path)
    }

    fn realtime_nanos(&self) -> i64 {
        self.clock
            .lock()
            .unwrap()
            .unwrap_or_else(crate::clock::system_realtime_nanos)
    }

    /// Records the set and makes the fake clock read `nanos`.
    fn set_realtime_nanos(&self, nanos: i64) -> Result<(), HostError> {
        self.clock_sets.lock().unwrap().push(nanos);
        self.set_clock(nanos);
        Ok(())
    }

    /// Records the seed, unless the fake pool refuses.
    fn add_entropy(&self, seed: &[u8]) -> Result<EntropyAdded, HostError> {
        if *self.entropy_refused.lock().unwrap() {
            return Err(HostError("fake pool refuses seeds".into()));
        }
        self.seeds.lock().unwrap().push(seed.to_vec());
        Ok(EntropyAdded {
            bytes: seed.len(),
            crng_reseeded: true,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limits(timeout: Duration, max: usize) -> Limits {
        Limits {
            timeout,
            max_stdout: max,
            max_stderr: max,
        }
    }

    #[tokio::test]
    async fn run_limited_keeps_each_stream_up_to_its_cap_and_reports_the_exit() {
        let cmd = Cmd::new("sh", ["-c", "printf 0123456789; printf abc >&2; exit 3"]);
        let out = SystemHost
            .run_limited(&cmd, &limits(Duration::from_secs(60), 4))
            .await
            .unwrap();
        assert_eq!(out.status, Some(3));
        assert_eq!(
            (out.stdout.as_slice(), out.stdout_truncated),
            (&b"0123"[..], true)
        );
        assert_eq!(
            (out.stderr.as_slice(), out.stderr_truncated),
            (&b"abc"[..], false)
        );
        assert!(!out.timed_out);
    }

    #[tokio::test(start_paused = true)]
    async fn run_limited_kills_the_process_group_at_the_timeout() {
        // The background sleep holds stdout open: the call returns only because the whole
        // group is killed (or, failing that, after the drain grace).
        let cmd = Cmd::new("sh", ["-c", "sleep 600 & sleep 600"]);
        let out = SystemHost
            .run_limited(&cmd, &limits(Duration::from_secs(5), 16))
            .await
            .unwrap();
        assert!(out.timed_out);
        assert_eq!(out.status, None, "killed by a signal");
    }
}
