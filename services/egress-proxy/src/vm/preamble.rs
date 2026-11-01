//! The `MAGNET-VM 1 <vm_id>\r\n` line a guest sends before its HTTP bytes.

use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};

use crate::decision::{ReasonCode, VM_PREAMBLE_INVALID};

/// Fixed line prefix (magic and version).
pub const PREAMBLE_PREFIX: &str = "MAGNET-VM 1 ";
/// Maximum preamble length in bytes, CRLF included.
pub const MAX_PREAMBLE_BYTES: usize = 80;
/// Time allowed to receive the whole preamble.
pub const PREAMBLE_TIMEOUT: Duration = Duration::from_secs(5);
/// Longest accepted VM id.
const MAX_VM_ID_LEN: usize = 64;
/// Line terminator.
const CRLF: &[u8] = b"\r\n";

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

fn parse_line(line: &[u8]) -> Result<String, PreambleError> {
    let text = std::str::from_utf8(&line[..line.len() - CRLF.len()])
        .map_err(|_| PreambleError::Malformed)?;
    text.strip_prefix(PREAMBLE_PREFIX)
        .filter(|id| valid_vm_id(id))
        .map(str::to_owned)
        .ok_or(PreambleError::Malformed)
}

/// Reads and validates the preamble, consuming exactly its bytes.
///
/// # Errors
/// [`PreambleError`] on a bad line, a stream error, or the 5 s deadline.
pub async fn read_preamble<R: AsyncRead + Unpin>(r: &mut R) -> Result<String, PreambleError> {
    read_preamble_within(r, PREAMBLE_TIMEOUT).await
}

/// [`read_preamble`] with an explicit deadline (tests pass a zero one).
///
/// # Errors
/// See [`read_preamble`].
pub async fn read_preamble_within<R: AsyncRead + Unpin>(
    r: &mut R,
    limit: Duration,
) -> Result<String, PreambleError> {
    let line = tokio::time::timeout(limit, read_line(r))
        .await
        .map_err(|_| PreambleError::Timeout)??;
    parse_line(&line)
}
