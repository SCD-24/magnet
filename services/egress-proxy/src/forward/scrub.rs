//! Scrubbing secret values out of a relayed response body (threat model M11).
//!
//! The header path drops a response header that holds a secret value; a body
//! cannot be dropped, so every occurrence of a secret is replaced with
//! [`MARKER`]. The body streams: a match may straddle two chunks, so the tail
//! that could still start a match is held back until the next chunk (or the
//! end of the body) decides it. All patterns are searched in one pass
//! (Aho-Corasick, leftmost-longest), and their number and total size are budgeted
//! ([`MAX_PATTERNS`], [`MAX_PATTERN_BYTES`]), so a response costs time linear in its length
//! whatever the secret looks like.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use aho_corasick::{AhoCorasick, AhoCorasickKind, MatchKind};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use sha2::{Digest, Sha256};

use super::encoded::{add_encoded, Patterns};
use super::BoxError;

/// What replaces a secret in a body.
pub(crate) const MARKER: &[u8] = b"[REDACTED]";

/// Shortest derived form worth scrubbing; shorter ones would redact ordinary text.
const MIN_DERIVED: usize = 6;

/// Most patterns (plain and encoded) a response is scrubbed for. A plain form is always kept;
/// encoded spellings are added only while they fit (see [`Patterns`]).
pub(super) const MAX_PATTERNS: usize = 512;

/// Most bytes of patterns in all; the same rule as [`MAX_PATTERNS`].
pub(super) const MAX_PATTERN_BYTES: usize = 64 * 1024;

/// How long a built [`Matcher`] is reused. Short, so a revoked or replaced secret does not
/// outlive it in memory by much.
const MATCHER_TTL: Duration = Duration::from_secs(60);

/// Most matchers kept at once.
const MATCHER_CACHE_MAX: usize = 32;

/// Every form of `secrets` a server could echo back, within the budget of [`MAX_PATTERNS`] and
/// [`MAX_PATTERN_BYTES`]: each header value as injected; for an `Authorization`-style
/// `<scheme> <credential>` value (`Bearer`, `Token`, `Basic`) the credential alone; for `Basic`
/// also the decoded `user:password` and the password; and then, as far as the budget lasts, each
/// of those JSON-escaped (`\/`, `\uXXXX`) or percent-encoded (`%2B`, `%2f`) as a server may echo it.
/// The plain forms (raw and base64) are never dropped for the budget; the encoded ones are
/// added uniform spellings first, then combinations, then single changes.
pub(super) fn patterns(secrets: &[&str]) -> Vec<Vec<u8>> {
    let plain: Vec<Vec<u8>> = secrets
        .iter()
        .filter(|s| !s.is_empty())
        .flat_map(|s| derived(s))
        .collect();
    let mut out = Patterns::new(MAX_PATTERNS, MAX_PATTERN_BYTES);
    for form in &plain {
        out.require(form.clone());
    }
    add_encoded(&plain, &mut out);
    out.into_vec()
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

/// What to look for in a response: every pattern of [`patterns`] in one automaton, so a scan costs
/// the length of the text, not the length times the number of patterns.
pub(crate) struct Matcher {
    automaton: AhoCorasick,
    /// Length of the longest pattern.
    window: usize,
}

/// The automaton for a response could not be built. Never read as "nothing to scrub": the
/// relay refuses the response (502 `response_scrub_unsupported`) instead of sending it unscrubbed.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct MatcherUnavailable;

impl Matcher {
    /// A matcher for `patterns` made by `build`; `Ok(None)` when there are none, and
    /// `Err` when `build` fails (fail closed: the caller must not treat it as "nothing to scrub").
    pub(super) fn from_patterns_with(
        patterns: &[Vec<u8>],
        build: impl FnOnce(&[Vec<u8>]) -> Option<AhoCorasick>,
    ) -> Result<Option<Self>, MatcherUnavailable> {
        let Some(window) = patterns.iter().map(Vec::len).max() else {
            return Ok(None);
        };
        let automaton = build(patterns).ok_or(MatcherUnavailable)?;
        Ok(Some(Self { automaton, window }))
    }

    /// The real build: a contiguous NFA keeps the memory near the size of the patterns; a DFA would not.
    pub(super) fn build_automaton(patterns: &[Vec<u8>]) -> Option<AhoCorasick> {
        AhoCorasick::builder()
            .match_kind(MatchKind::LeftmostLongest)
            .kind(Some(AhoCorasickKind::ContiguousNFA))
            .build(patterns)
            .map_err(|e| tracing::error!(error = %e, "response scrub automaton build failed"))
            .ok()
    }

    /// A matcher for `secrets`, built now; `Ok(None)` when there is nothing to scrub.
    pub(super) fn build(secrets: &[&str]) -> Result<Option<Self>, MatcherUnavailable> {
        Self::from_patterns_with(&patterns(secrets), Self::build_automaton)
    }

    /// A matcher for `secrets`, reused while the same secrets come back within [`MATCHER_TTL`]:
    /// building one is the expensive part and the secrets of a credential do not change per request.
    /// `Ok(None)` when there is nothing to scrub; `Err` when the matcher cannot be built.
    pub(crate) fn for_secrets(secrets: &[&str]) -> Result<Option<Arc<Self>>, MatcherUnavailable> {
        static CACHE: Mutex<Cache> = Mutex::new(BTreeMap::new());
        cached(&CACHE, Instant::now(), cache_key(secrets), || {
            Self::build(secrets)
        })
    }

    /// True if `text` holds any pattern.
    pub(super) fn is_match(&self, text: &[u8]) -> bool {
        self.automaton.is_match(text)
    }
}

/// The matcher in `cache` under `key`, or the one `build` makes (stored when there is one).
/// Every call, hit or miss, first drops the entries older than [`MATCHER_TTL`] at `now`, so a
/// replaced or revoked secret's patterns do not stay in memory on a proxy that sees no misses.
/// The sweep is bounded by [`MATCHER_CACHE_MAX`].
pub(super) fn cached(
    cache: &Mutex<Cache>,
    now: Instant,
    key: [u8; 32],
    build: impl FnOnce() -> Result<Option<Matcher>, MatcherUnavailable>,
) -> Result<Option<Arc<Matcher>>, MatcherUnavailable> {
    let lock = || cache.lock().unwrap_or_else(PoisonError::into_inner);
    {
        let mut held = lock();
        held.retain(|_, (built, _)| now.saturating_duration_since(*built) < MATCHER_TTL);
        if let Some((_, matcher)) = held.get(&key) {
            return Ok(Some(matcher.clone()));
        }
    }
    // Built outside the lock: two requests may both build one, which only costs time.
    let Some(matcher) = build()?.map(Arc::new) else {
        return Ok(None);
    };
    let mut held = lock();
    if held.len() >= MATCHER_CACHE_MAX {
        held.clear();
    }
    held.insert(key, (now, matcher.clone()));
    Ok(Some(matcher))
}

/// Built matchers by the digest of their secrets, with when each was built.
pub(super) type Cache = BTreeMap<[u8; 32], (Instant, Arc<Matcher>)>;

/// What identifies a set of secrets in the cache: a digest, so the secrets themselves are not
/// kept as keys.
fn cache_key(secrets: &[&str]) -> [u8; 32] {
    let mut hash = Sha256::new();
    for s in secrets {
        hash.update(s.len().to_le_bytes());
        hash.update(s.as_bytes());
    }
    hash.finalize().into()
}

/// Replaces secrets in a byte stream, chunk by chunk.
pub(crate) struct BodyScrubber {
    matcher: Arc<Matcher>,
    /// Tail of the input not yet decided: shorter than 1.5 windows.
    held: Vec<u8>,
}

impl BodyScrubber {
    /// A scrubber for `secrets`; `None` when there is nothing to scrub.
    #[cfg(test)]
    pub(crate) fn new(secrets: &[&str]) -> Option<Self> {
        Matcher::build(secrets)
            .ok()
            .flatten()
            .map(|m| Self::with(Arc::new(m)))
    }

    /// A scrubber that looks for what `matcher` holds.
    pub(crate) fn with(matcher: Arc<Matcher>) -> Self {
        Self {
            matcher,
            held: Vec::new(),
        }
    }

    /// Scrubs `input`, deciding every position that has a full window ahead; returns the
    /// output and how many input bytes it decided.
    fn scan(&self, input: &[u8], last: bool) -> (Vec<u8>, usize) {
        // Positions below `decided` cannot start a match that is still incomplete.
        let decided = if last {
            input.len()
        } else {
            input.len().saturating_sub(self.matcher.window - 1)
        };
        let mut out = Vec::with_capacity(input.len());
        let mut at = 0;
        for m in self.matcher.automaton.find_iter(input) {
            if m.start() >= decided {
                break;
            }
            out.extend_from_slice(&input[at..m.start()]);
            out.extend_from_slice(MARKER);
            at = m.end();
        }
        let used = at.max(decided);
        out.extend_from_slice(&input[at..used]);
        (out, used)
    }

    /// Takes the next chunk; returns what is now safe to send. A scan is only worth its cost
    /// once half a window of new bytes is in: a body sent in tiny chunks must not make every
    /// chunk rescan the whole held tail.
    pub(crate) fn push(&mut self, chunk: &[u8]) -> Vec<u8> {
        self.held.extend_from_slice(chunk);
        let window = self.matcher.window;
        if self.held.len() < window + window / 2 {
            return Vec::new();
        }
        let mut input = std::mem::take(&mut self.held);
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
