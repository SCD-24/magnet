//! The DNS wire format of the stub: parsing a query and building its reply.

use std::net::Ipv4Addr;

use super::{hostname_byte, normalize_name, AllocError, FakeDns, MAX_LABEL_LEN};

/// TTL of every A record the stub answers with, in seconds.
pub const ANSWER_TTL: u32 = 60;

const HEADER_LEN: usize = 12;
const MAX_WIRE_NAME: usize = 255;
const TYPE_A: u16 = 1;
const CLASS_IN: u16 = 1;
const FLAG_QR: u16 = 0x8000;
const OPCODE_MASK: u16 = 0x7800;
const FLAG_AA: u16 = 0x0400;
const FLAG_RD: u16 = 0x0100;
const FLAG_RA: u16 = 0x0080;
/// Response code: no error.
pub const NOERROR: u16 = 0;
/// Response code: the query could not be parsed.
pub const FORMERR: u16 = 1;
/// Response code: no address could be handed out.
pub const SERVFAIL: u16 = 2;
/// Response code: the name has nothing to proxy.
pub const NXDOMAIN: u16 = 3;
/// Response code: the opcode is not a standard query.
pub const NOTIMP: u16 = 4;

/// A parsed standard query.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Query {
    /// Transaction id.
    pub id: u16,
    /// Header flags of the query.
    pub flags: u16,
    /// The name lowercased, dot-joined; `None` when a label holds a non-hostname byte.
    pub name: Option<String>,
    /// Query type.
    pub qtype: u16,
    /// Query class.
    pub qclass: u16,
    /// Offset just past the question section.
    pub question_end: usize,
}

/// Why a packet got no answer to its question.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reject {
    /// Not answered at all (too short for a header, or a response).
    Drop,
    /// Answered with a bare header carrying `rcode`.
    Error {
        /// Transaction id.
        id: u16,
        /// Header flags of the query.
        flags: u16,
        /// Response code.
        rcode: u16,
    },
}

fn be16(p: &[u8], at: usize) -> Option<u16> {
    p.get(at..at + 2).map(|b| u16::from_be_bytes([b[0], b[1]]))
}

/// Parses a query with exactly one question. Compression pointers are refused: a query has
/// nothing to point back to.
pub fn parse_query(p: &[u8]) -> Result<Query, Reject> {
    let (Some(id), Some(flags)) = (be16(p, 0), be16(p, 2)) else {
        return Err(Reject::Drop);
    };
    if p.len() < HEADER_LEN || flags & FLAG_QR != 0 {
        return Err(Reject::Drop);
    }
    let err = |rcode| Reject::Error { id, flags, rcode };
    if flags & OPCODE_MASK != 0 {
        return Err(err(NOTIMP));
    }
    if be16(p, 4) != Some(1) {
        return Err(err(FORMERR));
    }
    let (name, qtype, qclass, question_end) = read_question(p).ok_or(err(FORMERR))?;
    Ok(Query {
        id,
        flags,
        name,
        qtype,
        qclass,
        question_end,
    })
}

/// The question after the header: its name, type, class and the offset after it.
fn read_question(p: &[u8]) -> Option<(Option<String>, u16, u16, usize)> {
    let (name, end) = read_name(p, HEADER_LEN)?;
    Some((name, be16(p, end)?, be16(p, end + 2)?, end + 4))
}

/// The name starting at `at` and the offset after it; `None` when it is malformed.
fn read_name(p: &[u8], mut at: usize) -> Option<(Option<String>, usize)> {
    let mut labels: Vec<&[u8]> = Vec::new();
    let mut wire_len = 1;
    loop {
        let len = usize::from(*p.get(at)?);
        at += 1;
        if len == 0 {
            return Some((join_labels(&labels), at));
        }
        wire_len += len + 1;
        if len > MAX_LABEL_LEN || wire_len > MAX_WIRE_NAME {
            return None;
        }
        labels.push(p.get(at..at + len)?);
        at += len;
    }
}

fn join_labels(labels: &[&[u8]]) -> Option<String> {
    let lower = |l: &&[u8]| l.to_ascii_lowercase();
    let lowered: Vec<Vec<u8>> = labels.iter().map(lower).collect();
    if !lowered.iter().all(|l| l.iter().copied().all(hostname_byte)) {
        return None;
    }
    String::from_utf8(lowered.join(&b'.')).ok()
}

/// The reply to `packet`, or `None` when it gets none. Never sends anything anywhere.
#[must_use]
pub fn answer(map: &FakeDns, packet: &[u8]) -> Option<Vec<u8>> {
    match parse_query(packet) {
        Ok(q) => Some(answer_query(map, &q, &packet[HEADER_LEN..q.question_end])),
        Err(Reject::Drop) => None,
        Err(Reject::Error { id, flags, rcode }) => Some(header(id, flags, rcode, 0, 0)),
    }
}

fn answer_query(map: &FakeDns, q: &Query, question: &[u8]) -> Vec<u8> {
    let name = q.name.as_deref().ok_or(AllocError::InvalidName);
    let resolved = name.and_then(|n| {
        if q.qtype == TYPE_A && q.qclass == CLASS_IN {
            map.lookup_or_alloc(n).map(Some)
        } else {
            normalize_name(n)
                .map(|_| None)
                .ok_or(AllocError::InvalidName)
        }
    });
    let (rcode, ip) = match resolved {
        Ok(ip) => (NOERROR, ip),
        Err(AllocError::InvalidName) => (NXDOMAIN, None),
        Err(AllocError::PoolExhausted) => (SERVFAIL, None),
    };
    let mut out = header(q.id, q.flags, rcode, 1, u16::from(ip.is_some()));
    out.extend_from_slice(question);
    if let Some(ip) = ip {
        push_a_record(&mut out, ip);
    }
    out
}

/// An A record for the question's name (a pointer to offset 12) with [`ANSWER_TTL`].
fn push_a_record(out: &mut Vec<u8>, ip: Ipv4Addr) {
    out.extend_from_slice(&[0xC0, 0x0C, 0, 1, 0, 1]);
    out.extend_from_slice(&ANSWER_TTL.to_be_bytes());
    out.extend_from_slice(&[0, 4]);
    out.extend_from_slice(&ip.octets());
}

fn header(id: u16, query_flags: u16, rcode: u16, qdcount: u16, ancount: u16) -> Vec<u8> {
    let echoed = query_flags & (OPCODE_MASK | FLAG_RD);
    let flags = FLAG_QR | FLAG_AA | FLAG_RA | echoed | rcode;
    let mut out = Vec::with_capacity(64);
    for field in [id, flags, qdcount, ancount, 0, 0] {
        out.extend_from_slice(&field.to_be_bytes());
    }
    out
}

#[cfg(test)]
#[path = "wire_tests.rs"]
mod tests;
