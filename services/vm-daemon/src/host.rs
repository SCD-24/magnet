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

const KILLED_DRAIN_GRACE: Duration = Duration::from_secs(1);
const READ_CHUNK: usize = 8_192;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cmd {
    pub program: String,
    pub args: Vec<String>,
    pub stdin: Option<String>,
}

impl Cmd {
    pub fn new<S: Into<String>>(program: &str, args: impl IntoIterator<Item = S>) -> Self {
        Self {
            program: program.to_string(),
            args: args.into_iter().map(Into::into).collect(),
            stdin: None,
        }
    }

    #[must_use]
    pub fn line(&self) -> String {
        std::iter::once(self.program.as_str())
            .chain(self.args.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Output {
    pub status: i32,
    pub stdout: String,
}

impl Output {
    #[must_use]
    pub fn ok(&self) -> bool {
        self.status == 0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub timeout: Duration,
    pub max_stdout: usize,
    pub max_stderr: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Limited {
    pub status: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub timed_out: bool,
}

#[must_use]
pub fn keep(bytes: &[u8], max: usize) -> (Vec<u8>, bool) {
    (bytes[..bytes.len().min(max)].to_vec(), bytes.len() > max)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostError(pub String);

impl fmt::Display for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "host error: {}", self.0)
    }
}

impl std::error::Error for HostError {}

#[async_trait]
pub trait Host: Send + Sync {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError>;
    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError>;
    fn exists(&self, path: &str) -> bool;
    fn realtime_nanos(&self) -> i64 {
        crate::clock::system_realtime_nanos()
    }
    fn set_realtime_nanos(&self, _nanos: i64) -> Result<(), HostError> {
        Err(HostError("this host cannot set the clock".into()))
    }
    fn add_entropy(&self, _seed: &[u8]) -> Result<EntropyAdded, HostError> {
        Err(HostError("this host cannot add entropy".into()))
    }
}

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

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LimitedReply {
    pub status: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub hangs: bool,
}

#[derive(Debug, Default)]
pub struct FakeHost {
    calls: Mutex<Vec<Cmd>>,
    replies: Mutex<HashMap<String, (i32, String)>>,
    limited_replies: Mutex<HashMap<String, LimitedReply>>,
    limits: Mutex<Vec<Limits>>,
    paths: Mutex<Vec<String>>,
    clock: Mutex<Option<i64>>,
    clock_sets: Mutex<Vec<i64>>,
    seeds: Mutex<Vec<Vec<u8>>>,
    entropy_refused: Mutex<bool>,
}

impl FakeHost {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reply(&self, prefix: &str, status: i32, stdout: &str) {
        self.replies
            .lock()
            .unwrap()
            .insert(prefix.to_string(), (status, stdout.to_string()));
    }

    pub fn reply_limited(&self, prefix: &str, reply: LimitedReply) {
        self.limited_replies
            .lock()
            .unwrap()
            .insert(prefix.to_string(), reply);
    }

    #[must_use]
    pub fn limits(&self) -> Vec<Limits> {
        self.limits.lock().unwrap().clone()
    }

    pub fn add_path(&self, path: &str) {
        self.paths.lock().unwrap().push(path.to_string());
    }

    #[must_use]
    pub fn lines(&self) -> Vec<String> {
        self.calls.lock().unwrap().iter().map(Cmd::line).collect()
    }

    #[must_use]
    pub fn calls(&self) -> Vec<Cmd> {
        self.calls.lock().unwrap().clone()
    }

    pub fn set_clock(&self, nanos: i64) {
        *self.clock.lock().unwrap() = Some(nanos);
    }

    #[must_use]
    pub fn clock_sets(&self) -> Vec<i64> {
        self.clock_sets.lock().unwrap().clone()
    }

    #[must_use]
    pub fn seeds(&self) -> Vec<Vec<u8>> {
        self.seeds.lock().unwrap().clone()
    }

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

    fn set_realtime_nanos(&self, nanos: i64) -> Result<(), HostError> {
        self.clock_sets.lock().unwrap().push(nanos);
        self.set_clock(nanos);
        Ok(())
    }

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
        let cmd = Cmd::new("sh", ["-c", "sleep 600 & sleep 600"]);
        let out = SystemHost
            .run_limited(&cmd, &limits(Duration::from_secs(5), 16))
            .await
            .unwrap();
        assert!(out.timed_out);
        assert_eq!(out.status, None, "killed by a signal");
    }
}
