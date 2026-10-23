//! Input filter for the RFB (RFC 6143) client-to-server stream of a desktop viewer.
//!
//! The filter follows the handshake, then splits the stream into messages and drops every input
//! message (key, pointer, clipboard, resize, xvp, QEMU extended key) unless input is allowed when
//! that message starts; everything else passes through byte-exact. Input that stops being allowed
//! while an allowed input message's payload is still arriving closes the stream. The stream is parsed, not
//! pattern-matched, so a message cannot be smuggled across chunk borders. Anything unsupported or
//! unknown is an [`RfbProtocolError`] and the stream must be closed (fail closed). Mirrors
//! `services/platform-api/src/rfb-filter.ts`.

use std::fmt;

const MSG_SET_PIXEL_FORMAT: u8 = 0;
const MSG_SET_ENCODINGS: u8 = 2;
const MSG_UPDATE_REQUEST: u8 = 3;
const MSG_KEY: u8 = 4;
const MSG_POINTER: u8 = 5;
const MSG_CUT_TEXT: u8 = 6;
const MSG_FENCE: u8 = 248;
const MSG_XVP: u8 = 250;
const MSG_SET_DESKTOP_SIZE: u8 = 251;
const MSG_QEMU: u8 = 255;
const QEMU_EXTENDED_KEY: u8 = 0;

const SECURITY_NONE: u8 = 1;
const SECURITY_VNC: u8 = 2;
const VERSION_BYTES: usize = 12;
const AUTH_BYTES: usize = 16;
const SUPPORTED_VERSIONS: [&[u8]; 2] = [b"RFB 003.007\n", b"RFB 003.008\n"];
const QEMU_KEY_BYTES: usize = 12;
const SET_ENCODING_BYTES: usize = 4;
const SCREEN_BYTES: usize = 16;
/// Offsets of the length fields inside message heads.
const ENCODING_COUNT_AT: usize = 2;
const CUT_LENGTH_AT: usize = 4;
const FENCE_LENGTH_AT: usize = 8;
const SCREEN_COUNT_AT: usize = 6;

/// The viewer's byte stream is not a well-formed RFB client stream the filter supports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RfbProtocolError(pub &'static str);

impl fmt::Display for RfbProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for RfbProtocolError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Version,
    Security,
    Auth,
    Init,
    Messages,
}

/// Bytes of a message needed to know its total length.
fn head_bytes(kind: u8) -> Option<usize> {
    match kind {
        MSG_SET_PIXEL_FORMAT => Some(20),
        MSG_SET_ENCODINGS | MSG_XVP => Some(4),
        MSG_UPDATE_REQUEST => Some(10),
        MSG_KEY | MSG_CUT_TEXT | MSG_SET_DESKTOP_SIZE => Some(8),
        MSG_POINTER => Some(6),
        MSG_FENCE => Some(9),
        MSG_QEMU => Some(2),
        _ => None,
    }
}

fn total_length(head: &[u8]) -> Result<usize, RfbProtocolError> {
    let u16_at = |at: usize| usize::from(u16::from_be_bytes([head[at], head[at + 1]]));
    Ok(match head[0] {
        MSG_SET_ENCODINGS => SET_ENCODING_BYTES + SET_ENCODING_BYTES * u16_at(ENCODING_COUNT_AT),
        MSG_CUT_TEXT => {
            let raw: [u8; 4] = head[CUT_LENGTH_AT..CUT_LENGTH_AT + 4].try_into().unwrap();
            let len = i32::from_be_bytes(raw).unsigned_abs();
            head.len() + usize::try_from(len).map_err(|_| RfbProtocolError("cut text too long"))?
        }
        MSG_FENCE => head.len() + usize::from(head[FENCE_LENGTH_AT]),
        MSG_SET_DESKTOP_SIZE => head.len() + SCREEN_BYTES * usize::from(head[SCREEN_COUNT_AT]),
        MSG_QEMU if head[1] == QEMU_EXTENDED_KEY => QEMU_KEY_BYTES,
        MSG_QEMU => return Err(RfbProtocolError("unsupported QEMU message")),
        _ => head.len(),
    })
}

fn is_input(head: &[u8]) -> bool {
    matches!(
        head[0],
        MSG_KEY | MSG_POINTER | MSG_CUT_TEXT | MSG_XVP | MSG_SET_DESKTOP_SIZE
    ) || (head[0] == MSG_QEMU && head[1] == QEMU_EXTENDED_KEY)
}

/// Server-side filter state for one viewer stream.
#[derive(Debug)]
pub struct RfbInputFilter {
    phase: Phase,
    head: Vec<u8>,
    remaining: usize,
    pass: bool,
    input: bool,
}

impl Default for RfbInputFilter {
    fn default() -> Self {
        Self {
            phase: Phase::Version,
            head: Vec::new(),
            remaining: 0,
            pass: true,
            input: false,
        }
    }
}

impl RfbInputFilter {
    /// A filter at the start of a stream (before the client's `ProtocolVersion`).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds viewer bytes and returns the bytes that may be forwarded to the desktop.
    /// `allow_input` is asked once per input message, when its head is complete, and again for
    /// each further part of the payload of an input message it allowed.
    ///
    /// # Errors
    /// On an unsupported version, security type, QEMU message or an unknown message type, or
    /// when input stops being allowed during an allowed input message's payload; the stream must
    /// then be closed, nothing of `chunk` is to be forwarded.
    pub fn push(
        &mut self,
        chunk: &[u8],
        allow_input: &dyn Fn() -> bool,
    ) -> Result<Vec<u8>, RfbProtocolError> {
        let mut out = Vec::with_capacity(chunk.len());
        let mut at = 0;
        while at < chunk.len() {
            at += if self.remaining > 0 {
                self.skip_or_pass(&chunk[at..], &mut out, allow_input)?
            } else {
                self.gather(&chunk[at..], &mut out, allow_input)?
            };
        }
        Ok(out)
    }

    fn skip_or_pass(
        &mut self,
        rest: &[u8],
        out: &mut Vec<u8>,
        allow_input: &dyn Fn() -> bool,
    ) -> Result<usize, RfbProtocolError> {
        if self.pass && self.input && !allow_input() {
            return Err(RfbProtocolError("input lock lost during an input message"));
        }
        let take = self.remaining.min(rest.len());
        if self.pass {
            out.extend_from_slice(&rest[..take]);
        }
        self.remaining -= take;
        Ok(take)
    }

    fn wanted(&self) -> Result<usize, RfbProtocolError> {
        Ok(match self.phase {
            Phase::Version => VERSION_BYTES,
            Phase::Auth => AUTH_BYTES,
            Phase::Messages if self.head.is_empty() => 1,
            Phase::Messages => {
                head_bytes(self.head[0]).ok_or(RfbProtocolError("unknown client message"))?
            }
            Phase::Security | Phase::Init => 1,
        })
    }

    fn gather(
        &mut self,
        rest: &[u8],
        out: &mut Vec<u8>,
        allow_input: &dyn Fn() -> bool,
    ) -> Result<usize, RfbProtocolError> {
        let take = (self.wanted()? - self.head.len()).min(rest.len());
        self.head.extend_from_slice(&rest[..take]);
        if self.head.len() == self.wanted()? {
            self.complete(out, allow_input)?;
            self.head.clear();
        }
        Ok(take)
    }

    fn complete(
        &mut self,
        out: &mut Vec<u8>,
        allow_input: &dyn Fn() -> bool,
    ) -> Result<(), RfbProtocolError> {
        if self.phase == Phase::Messages {
            return self.message(out, allow_input);
        }
        self.phase = match self.phase {
            Phase::Version if SUPPORTED_VERSIONS.contains(&self.head.as_slice()) => Phase::Security,
            Phase::Version => return Err(RfbProtocolError("unsupported RFB version")),
            Phase::Security => match self.head[0] {
                SECURITY_NONE => Phase::Init,
                SECURITY_VNC => Phase::Auth,
                _ => return Err(RfbProtocolError("unsupported security type")),
            },
            Phase::Auth => Phase::Init,
            Phase::Init | Phase::Messages => Phase::Messages,
        };
        out.extend_from_slice(&self.head);
        Ok(())
    }

    fn message(
        &mut self,
        out: &mut Vec<u8>,
        allow_input: &dyn Fn() -> bool,
    ) -> Result<(), RfbProtocolError> {
        let total = total_length(&self.head)?;
        self.input = is_input(&self.head);
        self.pass = !self.input || allow_input();
        if self.pass {
            out.extend_from_slice(&self.head);
        }
        self.remaining = total - self.head.len();
        Ok(())
    }
}
