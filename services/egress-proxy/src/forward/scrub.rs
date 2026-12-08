//! Scrubbing secret values out of a relayed response body (threat model M11).
//!
//! The header path drops a response header that holds a secret value; a body
//! cannot be dropped, so every occurrence of a secret is replaced with
//! [`MARKER`]. The body streams: a match may straddle two chunks, so the tail
//! that could still start a match is held back until the next chunk (or the
//! end of the body) decides it.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use bytes::Bytes;
use futures_util::{Stream, StreamExt};

use super::encoded::encoded;
use super::BoxError;

/// What replaces a secret in a body.
pub(crate) const MARKER: &[u8] = b"[REDACTED]";

/// Shortest derived form worth scrubbing; shorter ones would redact ordinary text.
const MIN_DERIVED: usize = 6;

/// Every form of `secret` a server could echo back: the header value as
/// injected; for an `Authorization`-style `<scheme> <credential>` value
/// (`Bearer`, `Token`, `Basic`) the credential alone; for `Basic` also the
/// decoded `user:password` and the password; and each of those JSON-escaped
/// (`\/`, `\uXXXX`) or percent-encoded (`%2B`, `%2f`) as a server may echo it.
fn forms(secret: &str) -> Vec<Vec<u8>> {
    let plain = derived(secret);
    let spelled = plain.iter().flat_map(|f| encoded(f)).collect::<Vec<_>>();
    let mut out = plain;
    out.extend(spelled);
    out
}

/// The value as injected and what is derived from it, each in its plain spelling.
fn derived(secret: &str) -> Vec<Vec<u8>> {
    let mut out = vec![secret.as_bytes().to_vec()];
    let Some((scheme, rest)) = secret.split_once(' ') else {
        return out;
    };
    let rest = rest.trim();
    let basic = scheme.eq_ignore_ascii_case("basic");
    if !(basic || scheme.eq_ignore_ascii_case("bearer") || scheme.eq_ignore_ascii_case("token")) {
        return out;
    }
    out.push(rest.as_bytes().to_vec());
    if basic {
        if let Ok(decoded) = STANDARD.decode(rest) {
            if let Some(at) = decoded.iter().position(|b| *b == b':') {
                out.push(decoded[at + 1..].to_vec());
            }
            out.push(decoded);
        }
    }
    let full = secret.len();
    out.retain(|f| f.len() == full || f.len() >= MIN_DERIVED);
    out
}

/// Replaces secrets in a byte stream, chunk by chunk.
pub(crate) struct BodyScrubber {
    /// Needles, longest first, so the longest match wins at a position.
    needles: Vec<Vec<u8>>,
    /// Length of the longest needle.
    window: usize,
    /// Tail of the input not yet decided: always shorter than `window`.
    held: Vec<u8>,
}

/// Every needle for `secrets` (see [`forms`]), longest first, so the longest
/// match wins at a position. Built once per response and shared by the body
/// scrubber and the response-header check.
pub(crate) fn needles(secrets: &[&str]) -> Vec<Vec<u8>> {
    let mut out: Vec<Vec<u8>> = secrets
        .iter()
        .filter(|s| !s.is_empty())
        .flat_map(|s| forms(s))
        .filter(|n| !n.is_empty())
        .collect();
    out.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    out.dedup();
    out
}

impl BodyScrubber {
    /// A scrubber for `secrets`; `None` when there is nothing to scrub.
    #[cfg(test)]
    pub(crate) fn new(secrets: &[&str]) -> Option<Self> {
        Self::from_needles(needles(secrets))
    }

    /// A scrubber for `needles` (from [`needles`]); `None` when there are none.
    pub(crate) fn from_needles(needles: Vec<Vec<u8>>) -> Option<Self> {
        let window = needles.first()?.len();
        Some(Self {
            needles,
            window,
            held: Vec::new(),
        })
    }

    /// Scrubs `input`, deciding every position that has a full window ahead.
    fn scan(&self, input: &[u8], last: bool) -> (Vec<u8>, usize) {
        let mut out = Vec::with_capacity(input.len());
        let mut at = 0;
        while at < input.len() && (last || at + self.window <= input.len()) {
            let rest = &input[at..];
            if let Some(n) = self.needles.iter().find(|n| rest.starts_with(n)) {
                out.extend_from_slice(MARKER);
                at += n.len();
            } else {
                out.push(input[at]);
                at += 1;
            }
        }
        (out, at)
    }

    /// Takes the next chunk; returns what is now safe to send.
    pub(crate) fn push(&mut self, chunk: &[u8]) -> Vec<u8> {
        let mut input = std::mem::take(&mut self.held);
        input.extend_from_slice(chunk);
        let (out, used) = self.scan(&input, false);
        self.held = input.split_off(used);
        out
    }

    /// Ends the body; returns the held tail, scrubbed.
    pub(crate) fn finish(&mut self) -> Vec<u8> {
        let input = std::mem::take(&mut self.held);
        self.scan(&input, true).0
    }
}

/// `source` with every chunk scrubbed. A body error ends the stream at once:
/// the held tail is dropped, never sent unscrubbed.
pub(crate) fn scrub_stream<S>(
    source: S,
    scrubber: BodyScrubber,
) -> impl Stream<Item = Result<Bytes, BoxError>>
where
    S: Stream<Item = Result<Bytes, BoxError>> + Unpin,
{
    let state = (source, scrubber, false);
    let all = futures_util::stream::unfold(state, |(mut source, mut scrubber, done)| async move {
        if done {
            return None;
        }
        match source.next().await {
            Some(Ok(bytes)) => {
                let out = Bytes::from(scrubber.push(&bytes));
                Some((Ok(out), (source, scrubber, false)))
            }
            Some(Err(e)) => Some((Err(e), (source, scrubber, true))),
            None => {
                let out = Bytes::from(scrubber.finish());
                Some((Ok(out), (source, scrubber, true)))
            }
        }
    });
    all.filter(|item| std::future::ready(!matches!(item, Ok(b) if b.is_empty())))
}
