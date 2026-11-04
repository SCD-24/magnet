//! The line in front of a guest connection's HTTP bytes: `MAGNET-VM 1 <vm_id>\r\n`
//! or `MAGNET-VM 2 <vm_id> <user_id>\r\n`. The host-side computer-runtime relay
//! writes it before any guest byte, so a guest cannot choose its content.

use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};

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
    !id.is_empty()
        && id.len() <= MAX_VM_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b)))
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
