//! The line in front of a guest connection's HTTP bytes: `MAGNET-VM 1 <vm_id>\r\n`
//! or `MAGNET-VM 2 <vm_id> <user_id>\r\n`. The host-side computer-runtime relay
//! writes it before any guest byte, so a guest cannot choose its content.
//!
//! An optional second line may follow: `MAGNET-AGENT <ulid>\r\n` for an agent or
//! `MAGNET-AGENT system\r\n` for root system traffic. Without it the bytes
//! after the preamble are HTTP and pass through untouched. An agent's line may
//! end in ` nocred` (`MAGNET-AGENT <ulid> nocred\r\n`): the VM daemon writes
//! that for commands that install dependencies, and the connection is then
//! served by the registries path, which never carries a credential.

use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};

use crate::decision::{ReasonCode, VM_PREAMBLE_INVALID};

/// Fixed line prefix (magic and version).
pub const PREAMBLE_PREFIX: &str = "MAGNET-VM 1 ";
/// Fixed line prefix of the version that also names the VM's user.
pub const PREAMBLE_V2_PREFIX: &str = "MAGNET-VM 2 ";
/// Maximum preamble length in bytes, CRLF included.
pub const MAX_PREAMBLE_BYTES: usize = 80;
/// Time allowed to receive the whole preamble.
pub const PREAMBLE_TIMEOUT: Duration = Duration::from_secs(5);
/// Longest accepted VM id.
const MAX_VM_ID_LEN: usize = 64;
/// Line terminator.
const CRLF: &[u8] = b"\r\n";
/// Start of the optional agent line.
const AGENT_MARKER: &[u8] = b"MAGNET-AGENT";
/// Agent line value that marks root system traffic.
const SYSTEM_AGENT: &str = "system";
/// Length of a ULID.
const ULID_LEN: usize = 26;
/// End of an agent line that asks for the registries path: one space, one word.
const NOCRED_SUFFIX: &str = " nocred";

/// What a preamble says about the connection.
#[derive(Debug, PartialEq, Eq)]
pub struct VmPreamble {
    /// Guest VM id.
    pub vm_id: String,
    /// Owner of the VM (version 2 only); enables credential injection.
    pub user_id: Option<String>,
}

/// Why a preamble was rejected.
#[derive(Debug, PartialEq, Eq)]
pub enum PreambleError {
    /// Wrong prefix, bad id, or over-long line.
    Malformed,
    /// Not received within [`PREAMBLE_TIMEOUT`].
    Timeout,
    /// The stream ended or failed early.
    Io,
    /// A good preamble, then no HTTP or agent bytes within the limit. The
    /// HTTP header timeout would close this connection without a log line.
    Silent,
}

impl PreambleError {
    /// Refusal reason; always `vm_preamble_invalid`.
    #[must_use]
    pub fn reason(&self) -> ReasonCode {
        VM_PREAMBLE_INVALID
    }
}

/// Mirrors `validate_vm_id` in
/// `services/computer-runtime/src/driver/firecracker/layout.rs`: Crockford
/// base32 upper case (digits and A-Z without I, L, O, U), 1 to 64 long.
fn valid_vm_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_VM_ID_LEN && id.bytes().all(is_crockford)
}

fn is_crockford(b: u8) -> bool {
    b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b))
}

async fn read_line<R: AsyncRead + Unpin>(r: &mut R) -> Result<Vec<u8>, PreambleError> {
    let mut line = Vec::with_capacity(MAX_PREAMBLE_BYTES);
    while line.len() < MAX_PREAMBLE_BYTES {
        // One byte at a time: bytes after the CRLF belong to HTTP.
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

/// Reads and validates the preamble, consuming exactly its bytes.
///
/// # Errors
/// [`PreambleError`] on a bad line, a stream error, or the 5 s deadline.
pub async fn read_preamble<R: AsyncRead + Unpin>(r: &mut R) -> Result<VmPreamble, PreambleError> {
    read_preamble_within(r, PREAMBLE_TIMEOUT).await
}

/// [`read_preamble`] with an explicit deadline (tests pass a zero one).
///
/// # Errors
/// See [`read_preamble`].
pub async fn read_preamble_within<R: AsyncRead + Unpin>(
    r: &mut R,
    limit: Duration,
) -> Result<VmPreamble, PreambleError> {
    let line = tokio::time::timeout(limit, read_line(r))
        .await
        .map_err(|_| PreambleError::Timeout)??;
    parse_line(&line)
}

/// Who the optional agent line names; both unset when the line is absent.
#[derive(Debug, Default, PartialEq, Eq)]
struct AgentLine {
    agent_id: Option<String>,
    system: bool,
    nocred: bool,
}

/// Everything the connection head says: the preamble and the agent line.
#[derive(Debug, PartialEq, Eq)]
#[allow(clippy::struct_excessive_bools)] // independent facts of one head, read by name
pub struct VmHead {
    /// Guest VM id.
    pub vm_id: String,
    /// Owner of the VM (version 2 only).
    pub user_id: Option<String>,
    /// Agent ULID from a `MAGNET-AGENT` line; never the `system` marker.
    pub agent_id: Option<String>,
    /// True for the `MAGNET-AGENT system` marker.
    pub system: bool,
    /// True when the agent line ends in `nocred`; such a connection is served
    /// by the registries path.
    pub nocred: bool,
    /// Whether secrets attached only to `agent_id` may be injected. The line says nothing about it,
    /// so a head is read as true; the placement check clears it where root can act as a sibling.
    pub attached_secrets: bool,
    /// Whether root can act as a sibling on the shared VM, as the Guard said (log field only; it
    /// never changes `attached_secrets`). A head is read as false.
    pub shared_root: bool,
    /// Set when the line named an agent but the Guard could not answer whether it is placed on
    /// this VM: why, as the gate logs a Guard failure. `agent_id` is then `None`, and wherever the
    /// gate or the development rules would ask the Guard about the agent the connection is refused
    /// as a Guard outage refuses. A head is read as `None`.
    pub placement_failure: Option<&'static str>,
}

impl VmHead {
    /// This head with secrets attached only to its agent withheld (such a secret then needs an open
    /// window); all-agents secrets still apply. `shared_root` is the Guard's fact for the log.
    #[must_use]
    pub fn without_attached_secrets(self, shared_root: bool) -> Self {
        Self {
            attached_secrets: false,
            shared_root,
            ..self
        }
    }

    /// This head with the agent claim dropped. The connection is then served as one with no agent:
    /// no attached route and, under the enforcing gate or the development rules,
    /// `no_agent_identity`.
    #[must_use]
    pub fn without_agent(self) -> Self {
        Self {
            agent_id: None,
            ..self
        }
    }

    /// This head with the agent claim dropped because the Guard could not answer for it, for
    /// `reason`: no attached route, and `gate_unavailable` or `dev_gate_unavailable` where the Guard
    /// would be asked about the agent.
    #[must_use]
    pub fn with_placement_failure(self, reason: &'static str) -> Self {
        Self {
            placement_failure: Some(reason),
            ..self.without_agent()
        }
    }
}

/// A stream that yields `head` first, then the inner stream; writes pass through.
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

    /// How long the agent-line read took after the preamble.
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
    // Only an agent's ULID may carry the suffix: `system nocred` fails below.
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

/// Reads bytes until they are known to be an agent line (parsed, consumed) or
/// known not to be one (returned for replay to HTTP).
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

/// Reads the preamble and the optional agent line. `limit` bounds the wait
/// for the first bytes after the preamble: a client that stays silent gets
/// [`PreambleError::Silent`], as the HTTP header timeout would; the caller
/// hands HTTP only the rest of `limit` (see [`Replay::waited`]). Bytes that are not an agent line
/// are replayed in front of the stream.
///
/// # Errors
/// [`PreambleError`] on a bad preamble, a malformed or over-long agent line,
/// a stream error, or (as `Silent`) `limit`.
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
