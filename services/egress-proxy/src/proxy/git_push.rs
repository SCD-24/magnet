//! Reads a git push without doing any I/O: [`classify`] sorts a request on a
//! git host into read, fetch, push or refused, and [`parse`] reads the
//! command list (the pkt-line framed ref updates) at the start of a push body.
//!
//! Both fail closed: anything they cannot read exactly is refused or
//! unreadable, never guessed at.

/// Most bytes read for a command list, flush packet included.
pub const MAX_LIST_BYTES: usize = 65_536;
/// Most commands (ref updates) accepted in one push.
pub const MAX_COMMANDS: usize = 100;
/// Longest ref name accepted, in bytes.
pub const MAX_REF_BYTES: usize = 300;
/// Content-Type a push body carries, whatever its method or path.
const RECEIVE_PACK_REQUEST: &str = "application/x-git-receive-pack-request";

/// One ref update a push asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefUpdate {
    /// Full ref name, starting `refs/`.
    pub name: String,
    /// Object id the ref holds now, lower-case hex (all zeros: a create).
    pub old_sha: String,
    /// Object id the ref is to hold, lower-case hex (all zeros: a delete).
    pub new_sha: String,
}

/// What [`parse`] makes of the bytes received so far.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Parsed {
    /// The command list has not ended yet: read more and call again.
    Incomplete,
    /// A flush with no command before it: the probe git sends first.
    Probe {
        /// Bytes taken by the probe (always 4); later bytes are the caller's.
        consumed: usize,
    },
    /// A complete command list.
    Commands {
        /// The ref updates, in the order sent.
        updates: Vec<RefUpdate>,
        /// Offset just after the flush; the pack starts here.
        consumed: usize,
    },
    /// Not a command list this proxy will judge; the reason is a fixed tag.
    Refused(&'static str),
}

/// What kind of request a git host is being sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitRequest {
    /// `GET` or `HEAD`: reads only.
    Read,
    /// `POST` to `.../git-upload-pack`: a fetch.
    UploadPack,
    /// A push: `POST` to `.../git-receive-pack`, or any request with the
    /// receive-pack request Content-Type.
    Push,
    /// Anything else.
    Other,
    /// The path could not be read unambiguously.
    Unreadable,
}

/// Sorts a request on a git host. `method` is compared case-sensitively
/// (HTTP methods are upper-case on the wire), so `post` is [`GitRequest::Other`].
/// The path is normalised first, so an unreadable path is
/// [`GitRequest::Unreadable`] even when the Content-Type names a push.
#[must_use]
pub fn classify(method: &str, raw_path: &str, content_type: Option<&str>) -> GitRequest {
    let Some(path) = normalise(raw_path) else {
        return GitRequest::Unreadable;
    };
    if content_type.is_some_and(is_receive_pack_request) {
        return GitRequest::Push;
    }
    match method {
        "GET" | "HEAD" => GitRequest::Read,
        "POST" if path.ends_with("/git-receive-pack") => GitRequest::Push,
        "POST" if path.ends_with("/git-upload-pack") => GitRequest::UploadPack,
        _ => GitRequest::Other,
    }
}

/// True for the receive-pack request Content-Type, ignoring case,
/// surrounding space and any `;` parameters.
fn is_receive_pack_request(content_type: &str) -> bool {
    let essence = content_type.split(';').next().unwrap_or_default();
    essence.trim().eq_ignore_ascii_case(RECEIVE_PACK_REQUEST)
}

/// Drops the query, percent-decodes once and collapses runs of `/`. `None`
/// for a malformed escape, a `%` left after decoding (double encoding), a
/// NUL, a backslash, a `.` or `..` segment, or invalid UTF-8.
fn normalise(raw_path: &str) -> Option<String> {
    let path = raw_path.split('?').next().unwrap_or_default();
    let decoded = percent_decode(path.as_bytes())?;
    if decoded.iter().any(|b| matches!(b, b'%' | 0 | b'\\')) {
        return None;
    }
    let decoded = String::from_utf8(decoded).ok()?;
    if decoded.split('/').any(|seg| seg == "." || seg == "..") {
        return None;
    }
    let mut out = String::with_capacity(decoded.len());
    for c in decoded.chars() {
        if !(c == '/' && out.ends_with('/')) {
            out.push(c);
        }
    }
    Some(out)
}

/// Decodes `%XX` escapes once; `None` for a `%` without two hex digits.
fn percent_decode(path: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(path.len());
    let mut bytes = path.iter();
    while let Some(&b) = bytes.next() {
        if b == b'%' {
            let hi = hex_digit(*bytes.next()?)?;
            let lo = hex_digit(*bytes.next()?)?;
            out.push(hi << 4 | lo);
        } else {
            out.push(b);
        }
    }
    Some(out)
}

/// Value of one ASCII hex digit, either case.
fn hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Reads the command list at the start of `buf` (the push body received so
/// far). Bytes after the closing flush are never consumed.
#[must_use]
pub fn parse(buf: &[u8]) -> Parsed {
    let mut list = List::default();
    loop {
        match next_packet(buf, list.pos) {
            Packet::Incomplete => return Parsed::Incomplete,
            Packet::Refused(reason) => return Parsed::Refused(reason),
            Packet::Flush(end) => return list.finish(end),
            Packet::Data(payload, end) => {
                if let Err(reason) = list.take(payload) {
                    return Parsed::Refused(reason);
                }
                list.pos = end;
            }
        }
    }
}

/// One step of pkt-line reading.
enum Packet<'a> {
    /// The buffer ends before the packet does.
    Incomplete,
    /// Not a readable packet, or past the size limit.
    Refused(&'static str),
    /// A flush packet ending at the offset given.
    Flush(usize),
    /// A data packet's payload and the offset it ends at.
    Data(&'a [u8], usize),
}

/// Reads the packet starting at `pos`.
fn next_packet(buf: &[u8], pos: usize) -> Packet<'_> {
    let header_end = pos.saturating_add(4);
    if header_end > MAX_LIST_BYTES {
        return Packet::Refused("list_too_large");
    }
    let header = buf.get(pos..header_end.min(buf.len())).unwrap_or_default();
    let Some(len) = pkt_len(header) else {
        return Packet::Refused("pkt_length_invalid");
    };
    if header.len() < 4 {
        return Packet::Incomplete;
    }
    match len {
        0 => Packet::Flush(header_end),
        1..=3 => Packet::Refused("pkt_special"),
        _ => data_packet(buf, pos, len),
    }
}

/// Reads a data packet of `len` bytes (header included) at `pos`.
fn data_packet(buf: &[u8], pos: usize, len: usize) -> Packet<'_> {
    let end = pos.saturating_add(len);
    if end > MAX_LIST_BYTES {
        return Packet::Refused("list_too_large");
    }
    match buf.get(pos.saturating_add(4)..end) {
        Some(payload) => Packet::Data(payload, end),
        None => Packet::Incomplete,
    }
}

/// Value of a pkt-line length header, possibly partial; `None` when any
/// byte present is not a hex digit.
fn pkt_len(header: &[u8]) -> Option<usize> {
    header.iter().try_fold(0usize, |acc, &b| {
        Some(acc << 4 | usize::from(hex_digit(b)?))
    })
}

/// The command list read so far.
#[derive(Default)]
struct List {
    /// Offset of the next packet.
    pos: usize,
    /// Whether a `shallow` line came first.
    shallow: bool,
    /// Commands read so far.
    updates: Vec<RefUpdate>,
}

impl List {
    /// Takes one data packet: a leading `shallow` line or a command.
    fn take(&mut self, payload: &[u8]) -> Result<(), &'static str> {
        let line = payload.strip_suffix(b"\n").unwrap_or(payload);
        if line.starts_with(b"push-cert") {
            return Err("push_cert");
        }
        if self.updates.is_empty() {
            if let Some(id) = line.strip_prefix(b"shallow ") {
                object_id(id).ok_or("shallow_invalid")?;
                self.shallow = true;
                return Ok(());
            }
        }
        if self.updates.len() >= MAX_COMMANDS {
            return Err("too_many_commands");
        }
        self.updates.push(command(line)?);
        Ok(())
    }

    /// Ends the list at a flush packet ending at `end`.
    fn finish(self, end: usize) -> Parsed {
        match (self.updates.is_empty(), self.shallow) {
            (true, true) => Parsed::Refused("probe_after_shallow"),
            (true, false) => Parsed::Probe { consumed: end },
            (false, _) => Parsed::Commands {
                updates: self.updates,
                consumed: end,
            },
        }
    }
}

/// Reads `<old> SP <new> SP <ref> [NUL <capabilities>]`. Capabilities are
/// checked on every command, not just the first, so `push-options` is
/// refused wherever it appears.
fn command(line: &[u8]) -> Result<RefUpdate, &'static str> {
    let mut halves = line.splitn(2, |&b| b == 0);
    let update = halves.next().unwrap_or_default();
    if let Some(caps) = halves.next() {
        if caps.split(|&b| b == b' ').any(|cap| cap == b"push-options") {
            return Err("push_options");
        }
    }
    let mut parts = update.splitn(3, |&b| b == b' ');
    let (Some(old), Some(new), Some(name)) = (parts.next(), parts.next(), parts.next()) else {
        return Err("command_invalid");
    };
    let (Some(old_sha), Some(new_sha)) = (object_id(old), object_id(new)) else {
        return Err("object_id_invalid");
    };
    if old_sha.len() != new_sha.len() {
        return Err("object_id_invalid");
    }
    let name = ref_name(name).ok_or("ref_invalid")?;
    Ok(RefUpdate {
        name,
        old_sha,
        new_sha,
    })
}

/// A 40- or 64-digit hex object id, lower-cased.
fn object_id(id: &[u8]) -> Option<String> {
    let well_formed = matches!(id.len(), 40 | 64) && id.iter().all(u8::is_ascii_hexdigit);
    well_formed.then(|| String::from_utf8_lossy(id).to_ascii_lowercase())
}

/// A ref name of 1..=300 bytes of UTF-8 starting `refs/`, with no control
/// character or space (NUL is already split off by the caller).
fn ref_name(name: &[u8]) -> Option<String> {
    let name = std::str::from_utf8(name).ok()?;
    let ok = name.len() <= MAX_REF_BYTES
        && name.starts_with("refs/")
        && !name.chars().any(|c| c.is_control() || c == ' ');
    ok.then(|| name.to_owned())
}
