use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};

use crate::decision::{ReasonCode, VM_PREAMBLE_INVALID};

pub const PREAMBLE_PREFIX: &str = "MAGNET-VM 1 ";
pub const PREAMBLE_V2_PREFIX: &str = "MAGNET-VM 2 ";
pub const MAX_PREAMBLE_BYTES: usize = 80;
pub const PREAMBLE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_VM_ID_LEN: usize = 64;
const CRLF: &[u8] = b"\r\n";
const AGENT_MARKER: &[u8] = b"MAGNET-AGENT";
const SYSTEM_AGENT: &str = "system";
const ULID_LEN: usize = 26;
const NOCRED_SUFFIX: &str = " nocred";

#[derive(Debug, PartialEq, Eq)]
pub struct VmPreamble {
    pub vm_id: String,
    pub user_id: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PreambleError {
    Malformed,
    Timeout,
    Io,
    Silent,
}

impl PreambleError {
    #[must_use]
    pub fn reason(&self) -> ReasonCode {
        VM_PREAMBLE_INVALID
    }
}

fn valid_vm_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_VM_ID_LEN && id.bytes().all(is_crockford)
}

fn is_crockford(b: u8) -> bool {
    b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b))
}

async fn read_line<R: AsyncRead + Unpin>(r: &mut R) -> Result<Vec<u8>, PreambleError> {
    let mut line = Vec::with_capacity(MAX_PREAMBLE_BYTES);
    while line.len() < MAX_PREAMBLE_BYTES {
        let b = r.read_u8().await.map_err(|_| PreambleError::Io)?;
        line.push(b);
        if line.ends_with(CRLF) {
            return Ok(line);
        }
    }
    Err(PreambleError::Malformed)
}

fn valid_user_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn parse_v2(rest: &str) -> Option<VmPreamble> {
    let (vm_id, user_id) = rest.split_once(' ')?;
    (valid_vm_id(vm_id) && valid_user_id(user_id)).then(|| VmPreamble {
        vm_id: vm_id.to_owned(),
        user_id: Some(user_id.to_owned()),
    })
}

fn parse_v1(rest: &str) -> Option<VmPreamble> {
    valid_vm_id(rest).then(|| VmPreamble {
        vm_id: rest.to_owned(),
        user_id: None,
    })
}

fn parse_line(line: &[u8]) -> Result<VmPreamble, PreambleError> {
    let text = std::str::from_utf8(&line[..line.len() - CRLF.len()])
        .map_err(|_| PreambleError::Malformed)?;
    let parsed = match text.strip_prefix(PREAMBLE_V2_PREFIX) {
        Some(rest) => parse_v2(rest),
        None => text.strip_prefix(PREAMBLE_PREFIX).and_then(parse_v1),
    };
    parsed.ok_or(PreambleError::Malformed)
}

pub async fn read_preamble<R: AsyncRead + Unpin>(r: &mut R) -> Result<VmPreamble, PreambleError> {
    read_preamble_within(r, PREAMBLE_TIMEOUT).await
}

pub async fn read_preamble_within<R: AsyncRead + Unpin>(
    r: &mut R,
    limit: Duration,
) -> Result<VmPreamble, PreambleError> {
    let line = tokio::time::timeout(limit, read_line(r))
        .await
        .map_err(|_| PreambleError::Timeout)??;
    parse_line(&line)
}

#[derive(Debug, Default, PartialEq, Eq)]
struct AgentLine {
    agent_id: Option<String>,
    system: bool,
    nocred: bool,
}

#[derive(Debug, PartialEq, Eq)]
#[allow(clippy::struct_excessive_bools)]
pub struct VmHead {
    pub vm_id: String,
    pub user_id: Option<String>,
    pub agent_id: Option<String>,
    pub system: bool,
    pub nocred: bool,
    pub attached_secrets: bool,
    pub shared_root: bool,
    pub placement_failure: Option<&'static str>,
}

impl VmHead {
    #[must_use]
    pub fn without_attached_secrets(self, shared_root: bool) -> Self {
        Self {
            attached_secrets: false,
            shared_root,
            ..self
        }
    }

    #[must_use]
    pub fn without_agent(self) -> Self {
        Self {
            agent_id: None,
            ..self
        }
    }

    #[must_use]
    pub fn with_placement_failure(self, reason: &'static str) -> Self {
        Self {
            placement_failure: Some(reason),
            ..self.without_agent()
        }
    }
}

pub struct Replay<S> {
    head: Vec<u8>,
    pos: usize,
    inner: S,
    waited: Duration,
}

impl<S> Replay<S> {
    fn new(head: Vec<u8>, inner: S, waited: Duration) -> Self {
        Self {
            head,
            pos: 0,
            inner,
            waited,
        }
    }

    #[must_use]
    pub fn waited(&self) -> Duration {
        self.waited
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Replay<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let this = &mut *self;
        if this.pos < this.head.len() {
            let n = (this.head.len() - this.pos).min(buf.remaining());
            buf.put_slice(&this.head[this.pos..this.pos + n]);
            this.pos += n;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut this.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Replay<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, data)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

fn parse_agent(line: &[u8]) -> Result<AgentLine, PreambleError> {
    let text = std::str::from_utf8(&line[..line.len() - CRLF.len()])
        .map_err(|_| PreambleError::Malformed)?;
    let value = text
        .strip_prefix("MAGNET-AGENT ")
        .ok_or(PreambleError::Malformed)?;
    if value == SYSTEM_AGENT {
        return Ok(AgentLine {
            agent_id: None,
            system: true,
            nocred: false,
        });
    }
    let (id, nocred) = match value.strip_suffix(NOCRED_SUFFIX) {
        Some(id) => (id, true),
        None => (value, false),
    };
    if id.len() == ULID_LEN && id.bytes().all(is_crockford) {
        return Ok(AgentLine {
            agent_id: Some(id.to_owned()),
            system: false,
            nocred,
        });
    }
    Err(PreambleError::Malformed)
}

async fn peek_agent<R: AsyncRead + Unpin>(
    r: &mut R,
) -> Result<(AgentLine, Vec<u8>), PreambleError> {
    let mut seen = Vec::with_capacity(MAX_PREAMBLE_BYTES);
    loop {
        let in_line = seen.starts_with(AGENT_MARKER);
        let Ok(b) = r.read_u8().await else {
            return if in_line {
                Err(PreambleError::Io)
            } else {
                Ok((AgentLine::default(), seen))
            };
        };
        seen.push(b);
        if !seen.starts_with(AGENT_MARKER) && !AGENT_MARKER.starts_with(&seen) {
            return Ok((AgentLine::default(), seen));
        }
        if seen.ends_with(CRLF) && seen.starts_with(AGENT_MARKER) {
            return Ok((parse_agent(&seen)?, Vec::new()));
        }
        if seen.len() >= MAX_PREAMBLE_BYTES {
            return Err(PreambleError::Malformed);
        }
    }
}

pub async fn read_vm_head<S>(
    mut stream: S,
    limit: Duration,
) -> Result<(VmHead, Replay<S>), PreambleError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let VmPreamble { vm_id, user_id } = read_preamble(&mut stream).await?;
    let started = tokio::time::Instant::now();
    let (agent, head) = tokio::time::timeout(limit, peek_agent(&mut stream))
        .await
        .map_err(|_| PreambleError::Silent)??;
    let waited = started.elapsed();
    let AgentLine {
        agent_id,
        system,
        nocred,
    } = agent;
    let head_of = VmHead {
        vm_id,
        user_id,
        agent_id,
        system,
        nocred,
        attached_secrets: true,
        shared_root: false,
        placement_failure: None,
    };
    Ok((head_of, Replay::new(head, stream, waited)))
}
