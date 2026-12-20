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

pub(crate) const MARKER: &[u8] = b"[REDACTED]";

const MIN_DERIVED: usize = 6;

pub(super) const MAX_PATTERNS: usize = 512;

pub(super) const MAX_PATTERN_BYTES: usize = 64 * 1024;

const MATCHER_TTL: Duration = Duration::from_secs(60);

const MATCHER_CACHE_MAX: usize = 32;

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

pub(crate) struct Matcher {
    automaton: AhoCorasick,
    window: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct MatcherUnavailable;

impl Matcher {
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

    pub(super) fn build_automaton(patterns: &[Vec<u8>]) -> Option<AhoCorasick> {
        AhoCorasick::builder()
            .match_kind(MatchKind::LeftmostLongest)
            .kind(Some(AhoCorasickKind::ContiguousNFA))
            .build(patterns)
            .map_err(|e| tracing::error!(error = %e, "response scrub automaton build failed"))
            .ok()
    }

    pub(super) fn build(secrets: &[&str]) -> Result<Option<Self>, MatcherUnavailable> {
        Self::from_patterns_with(&patterns(secrets), Self::build_automaton)
    }

    pub(crate) fn for_secrets(secrets: &[&str]) -> Result<Option<Arc<Self>>, MatcherUnavailable> {
        static CACHE: Mutex<Cache> = Mutex::new(BTreeMap::new());
        cached(&CACHE, Instant::now(), cache_key(secrets), || {
            Self::build(secrets)
        })
    }

    pub(super) fn is_match(&self, text: &[u8]) -> bool {
        self.automaton.is_match(text)
    }
}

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

pub(super) type Cache = BTreeMap<[u8; 32], (Instant, Arc<Matcher>)>;

fn cache_key(secrets: &[&str]) -> [u8; 32] {
    let mut hash = Sha256::new();
    for s in secrets {
        hash.update(s.len().to_le_bytes());
        hash.update(s.as_bytes());
    }
    hash.finalize().into()
}

pub(crate) struct BodyScrubber {
    matcher: Arc<Matcher>,
    held: Vec<u8>,
}

impl BodyScrubber {
    #[cfg(test)]
    pub(crate) fn new(secrets: &[&str]) -> Option<Self> {
        Matcher::build(secrets)
            .ok()
            .flatten()
            .map(|m| Self::with(Arc::new(m)))
    }

    pub(crate) fn with(matcher: Arc<Matcher>) -> Self {
        Self {
            matcher,
            held: Vec::new(),
        }
    }

    fn scan(&self, input: &[u8], last: bool) -> (Vec<u8>, usize) {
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

    pub(crate) fn finish(&mut self) -> Vec<u8> {
        let input = std::mem::take(&mut self.held);
        self.scan(&input, true).0
    }
}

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
