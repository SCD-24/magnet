//! The body scrubber: whole, split and derived secrets, and the stream wrapper.

use std::fmt::Write;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use futures_util::StreamExt;

use super::encoded::{add_encoded, Patterns};
use super::scrub::{
    cached, patterns, scrub_stream, BodyScrubber, Cache, Matcher, MatcherUnavailable, MARKER,
    MAX_PATTERNS, MAX_PATTERN_BYTES,
};
use super::BoxError;
use crate::decision::ReasonCode;

const SECRET: &str = "Bearer fake-secret-value";
const TOKEN: &str = "fake-secret-value";

fn marker() -> String {
    String::from_utf8(MARKER.to_vec()).unwrap()
}

/// Scrubs `chunks` through one scrubber, as the relay does.
fn run(secrets: &[&str], chunks: &[&[u8]]) -> String {
    let mut s = BodyScrubber::new(secrets).expect("something to scrub");
    let mut out = Vec::new();
    for c in chunks {
        out.extend(s.push(c));
    }
    out.extend(s.finish());
    String::from_utf8(out).unwrap()
}

#[test]
fn nothing_to_scrub_gives_no_scrubber() {
    assert!(BodyScrubber::new(&[]).is_none());
    assert!(BodyScrubber::new(&[""]).is_none());
}

#[test]
fn the_value_and_the_credential_after_its_scheme_are_replaced() {
    let body = format!("a {SECRET} b {TOKEN} c");
    let want = format!("a {m} b {m} c", m = marker());
    assert_eq!(run(&[SECRET], &[body.as_bytes()]), want);
}

#[test]
fn text_without_a_secret_passes_unchanged() {
    assert_eq!(
        run(&[SECRET], &[b"Bearer is a word", b"; so is fake"]),
        "Bearer is a word; so is fake"
    );
}

#[test]
fn a_secret_split_at_every_byte_is_still_replaced() {
    let body = format!("x{SECRET}y{TOKEN}z");
    let want = format!("x{m}y{m}z", m = marker());
    let chunks: Vec<&[u8]> = body.as_bytes().chunks(1).collect();
    assert_eq!(run(&[SECRET], &chunks), want);
    for size in 2..9 {
        let chunks: Vec<&[u8]> = body.as_bytes().chunks(size).collect();
        assert_eq!(run(&[SECRET], &chunks), want, "chunk size {size}");
    }
}

#[test]
fn a_secret_cut_off_at_the_end_of_the_body_is_kept_as_text() {
    // A prefix of the secret is not the secret.
    assert_eq!(
        run(&[SECRET], &[b"ends Bearer fake-sec"]),
        "ends Bearer fake-sec"
    );
}

#[test]
fn a_plain_secret_without_a_scheme_is_replaced_whole() {
    let body = "key=abcdef123456&other=1";
    assert_eq!(
        run(&["abcdef123456"], &[body.as_bytes()]),
        format!("key={}&other=1", marker())
    );
}

#[test]
fn a_basic_credential_is_scrubbed_encoded_decoded_and_as_password() {
    // base64("user:pa55word")
    let secret = "Basic dXNlcjpwYTU1d29yZA==";
    let body = "e dXNlcjpwYTU1d29yZA== d user:pa55word p pa55word";
    let want = format!("e {m} d {m} p {m}", m = marker());
    assert_eq!(run(&[secret], &[body.as_bytes()]), want);
}

#[test]
fn a_short_derived_form_is_not_scrubbed() {
    // The credential after the scheme is under six bytes: only the whole value counts.
    assert_eq!(
        run(&["Bearer ab"], &[b"ab Bearer ab"]),
        format!("ab {}", marker())
    );
}

#[test]
fn several_secrets_are_all_replaced() {
    let out = run(
        &["first-secret", "second-secret"],
        &[b"first-secret/second-secret"],
    );
    assert_eq!(out, format!("{m}/{m}", m = marker()));
}

#[test]
fn the_longest_form_wins_at_a_position() {
    assert_eq!(run(&[SECRET], &[SECRET.as_bytes()]), marker());
}

async fn collect(
    chunks: Vec<Result<Bytes, BoxError>>,
    secrets: &[&str],
) -> Vec<Result<Bytes, String>> {
    let source = futures_util::stream::iter(chunks);
    let scrubber = BodyScrubber::new(secrets).unwrap();
    let clean = scrub_stream(source, scrubber);
    clean.map(|r| r.map_err(|e| e.to_string())).collect().await
}

#[tokio::test]
async fn the_stream_scrubs_across_chunks_and_flushes_the_tail() {
    let parts = [
        "see Bearer fake-",
        "secret-value and ",
        "fake-secret-value",
        " bye",
    ];
    let chunks = parts.iter().map(|p| Ok(Bytes::from(*p))).collect();
    let out = collect(chunks, &[SECRET]).await;
    let text: String = out
        .into_iter()
        .map(|r| String::from_utf8(r.unwrap().to_vec()).unwrap())
        .collect();
    assert_eq!(text, format!("see {m} and {m} bye", m = marker()));
}

#[tokio::test]
async fn a_body_error_drops_the_held_tail() {
    let boom: BoxError = "boom".into();
    let chunks = vec![Ok(Bytes::from("plain text Bearer fake-sec")), Err(boom)];
    let out = collect(chunks, &[SECRET]).await;
    let last = out.last().unwrap();
    assert_eq!(last.as_ref().unwrap_err(), "boom");
    let sent: String = out
        .iter()
        .filter_map(|r| r.as_ref().ok())
        .map(|b| String::from_utf8_lossy(b).into_owned())
        .collect();
    // The held bytes (a possible secret prefix) are never flushed after an error.
    assert!(!sent.contains("fake-sec"), "{sent}");
}

/// A base64-looking value with every character that an encoder may rewrite.
const TRICKY: &str = "abc+def/ghi=jkl";

#[test]
fn a_json_escaped_slash_is_replaced() {
    let body = r#"{"token":"abc+def\/ghi=jkl"}"#;
    assert_eq!(
        run(&[TRICKY], &[body.as_bytes()]),
        format!(r#"{{"token":"{}"}}"#, marker())
    );
}

#[test]
fn json_unicode_escapes_are_replaced_in_either_hex_case() {
    for body in [
        r"a abc\u002bdef\u002fghi\u003djkl z",
        r"a abc\u002Bdef\u002Fghi\u003Djkl z",
        r"a abc\u002bdef/ghi=jkl z",
        r"a abc+def\/ghi\u003djkl z",
    ] {
        assert_eq!(
            run(&[TRICKY], &[body.as_bytes()]),
            format!("a {} z", marker()),
            "{body}"
        );
    }
}

#[test]
fn percent_encoded_forms_are_replaced_in_either_hex_case() {
    for body in [
        "q=abc%2Bdef%2Fghi%3Djkl&x=1",
        "q=abc%2bdef%2fghi%3djkl&x=1",
        "q=abc%2Bdef/ghi=jkl&x=1",
        "q=abc+def%2Fghi%3Djkl&x=1",
    ] {
        assert_eq!(
            run(&[TRICKY], &[body.as_bytes()]),
            format!("q={}&x=1", marker()),
            "{body}"
        );
    }
}

#[test]
fn an_encoded_form_split_at_every_byte_is_still_replaced() {
    let body = r"x abc\u002bdef\/ghi%3Djkl y abc%2Bdef%2Fghi%3Djkl z";
    let body = body.replace("ghi%3Djkl y", "ghi\\u003djkl y");
    let want = format!("x {m} y {m} z", m = marker());
    for size in 1..12 {
        let chunks: Vec<&[u8]> = body.as_bytes().chunks(size).collect();
        assert_eq!(run(&[TRICKY], &chunks), want, "chunk size {size}");
    }
}

#[test]
fn a_space_in_a_secret_is_replaced_as_plus_or_percent_20() {
    let secret = "ApiKey abc def";
    assert_eq!(
        run(&[secret], &[b"a ApiKey+abc+def b ApiKey%20abc%20def c"]),
        format!("a {m} b {m} c", m = marker())
    );
}

#[test]
fn quotes_backslashes_and_non_ascii_are_replaced_when_json_escaped() {
    let secret = "pa\"ss\\wörd-1";
    for body in [
        r#"v pa\"ss\\wörd-1 v"#,
        r#"v pa\"ss\\w\u00f6rd-1 v"#,
        r"v pa\u0022ss\u005cw\u00f6rd-1 v",
        r"v pa\u0022ss\u005Cw\u00F6rd-1 v",
    ] {
        assert_eq!(
            run(&[secret], &[body.as_bytes()]),
            format!("v {} v", marker()),
            "{body}"
        );
    }
    assert_eq!(
        run(&[secret], &[b"v pa%22ss%5Cw%C3%B6rd-1 v"]),
        format!("v {} v", marker())
    );
}

#[test]
fn a_character_outside_the_basic_plane_is_replaced_as_a_surrogate_pair() {
    let secret = "key-😀-value";
    assert_eq!(
        run(&[secret], &[br"k key-\ud83d\ude00-value k"]),
        format!("k {} k", marker())
    );
    assert_eq!(
        run(&[secret], &[b"k key-%F0%9F%98%80-value k"]),
        format!("k {} k", marker())
    );
}

#[test]
fn the_credential_and_password_of_a_bearer_or_basic_value_are_scrubbed_encoded_too() {
    // base64("user:pa55word/+x") is "dXNlcjpwYTU1d29yZC8reA=="
    let secret = "Basic dXNlcjpwYTU1d29yZC8reA==";
    let body = r"c dXNlcjpwYTU1d29yZC8reA\u003d\u003d p pa55word\/+x p pa55word%2F%2Bx";
    assert_eq!(
        run(&[secret], &[body.as_bytes()]),
        format!("c {m} p {m} p {m}", m = marker())
    );
    assert_eq!(
        run(&["Bearer ab/cdefg+h"], &[br"t ab\/cdefg\u002bh t"]),
        format!("t {} t", marker())
    );
}

#[test]
fn a_plain_letters_and_digits_secret_has_no_extra_patterns() {
    let one = patterns(&["abcdef123456"]);
    assert_eq!(one, vec![b"abcdef123456".to_vec()]);
}

#[test]
fn a_secret_of_many_special_characters_keeps_the_pattern_count_bounded() {
    let secret = "a+b/c=d!e*f'g(h)i,j;k:l@m&n$o#p?q%r s[t]u{v}w|x";
    let count = patterns(&[secret]).len();
    assert!(count <= MAX_PATTERNS, "{count} patterns");
    // The spellings that matter still match.
    let all_escaped = secret.chars().fold(String::new(), |mut acc, c| {
        if c.is_ascii_alphanumeric() {
            acc.push(c);
        } else {
            let _ = write!(acc, "%{:02X}", c as u32);
        }
        acc
    });
    assert_eq!(run(&[secret], &[all_escaped.as_bytes()]), marker());
    assert_eq!(run(&[secret], &[secret.as_bytes()]), marker());
}

#[test]
fn text_that_only_resembles_an_encoded_secret_passes_unchanged() {
    assert_eq!(
        run(&[TRICKY], &[br"abc\u002bdef and abc%2Bxyz and abc\/def"]),
        r"abc\u002bdef and abc%2Bxyz and abc\/def"
    );
}

#[test]
fn an_encoded_value_in_a_response_header_counts_as_a_leak() {
    use super::injection::leaks;
    use http::HeaderValue;
    let m = Matcher::build(&[TRICKY]).unwrap().unwrap();
    let leaking = HeaderValue::from_static("https://x/cb?k=abc%2Bdef%2Fghi%3Djkl");
    assert!(leaks(&leaking, &m));
    assert!(!leaks(&HeaderValue::from_static("https://x/cb?k=abc"), &m));
}

/// `Basic base64(user:password)` for a `password` of `chars` CJK characters: about 8,174
/// characters for 2,040, near the 8,192 an API client may store. Every character is escaped in
/// both encodings, which is the costliest shape of secret.
fn worst_basic(chars: usize) -> String {
    let password: String = (0..chars)
        .map(|i| char::from_u32(0x4e00 + u32::try_from(i).unwrap()).unwrap())
        .collect();
    format!("Basic {}", STANDARD.encode(format!("user:{password}")))
}

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::time::{Duration, Instant};

fn total(list: &[Vec<u8>]) -> usize {
    list.iter().map(Vec::len).sum()
}

#[test]
fn a_long_non_ascii_basic_secret_stays_within_the_pattern_budget() {
    let secret = worst_basic(2_040);
    assert!(secret.len() <= 8_192, "{} chars", secret.len());
    let started = Instant::now();
    let list = patterns(&[&secret]);
    let built = started.elapsed();
    assert!(list.len() <= MAX_PATTERNS, "{} patterns", list.len());
    // The plain forms (value, credential, `user:password`, password) are kept past the budget;
    // they are as long as the secret, so allow for them on top of it.
    assert!(
        total(&list) <= MAX_PATTERN_BYTES + 4 * secret.len(),
        "{} bytes",
        total(&list)
    );
    assert!(built < Duration::from_secs(2), "built in {built:?}");
}

#[test]
fn the_worst_case_secret_is_built_and_scanned_in_bounded_time() {
    let secret = worst_basic(2_040);
    let started = Instant::now();
    let matcher = Arc::new(Matcher::build(&[&secret]).unwrap().expect("a matcher"));
    let built = started.elapsed();
    // 1 MiB that never matches, in 16 KiB chunks: one pass, not one pass per pattern.
    let chunk = vec![b'a'; 16 * 1024];
    let mut scrubber = BodyScrubber::with(matcher);
    let started = Instant::now();
    let mut out = 0;
    for _ in 0..64 {
        out += scrubber.push(&chunk).len();
    }
    out += scrubber.finish().len();
    let scanned = started.elapsed();
    assert_eq!(out, 64 * chunk.len());
    assert!(built < Duration::from_secs(2), "built in {built:?}");
    assert!(scanned < Duration::from_secs(5), "scanned in {scanned:?}");
}

#[test]
fn the_raw_and_base64_forms_are_scrubbed_whatever_the_budget() {
    let secret = worst_basic(2_040);
    let password: String = (0..2_040)
        .map(|i| char::from_u32(0x4e00 + i).unwrap())
        .collect();
    let credential = secret.strip_prefix("Basic ").unwrap();
    let body = format!("a {secret} b {credential} c user:{password} d {password} e");
    let want = format!("a {m} b {m} c {m} d {m} e", m = marker());
    assert_eq!(run(&[&secret], &[body.as_bytes()]), want);
    // Even a budget of nothing keeps what is required.
    let mut tiny = Patterns::new(0, 0);
    tiny.require(secret.clone().into_bytes());
    add_encoded(&[secret.clone().into_bytes()], &mut tiny);
    assert_eq!(tiny.into_vec(), vec![secret.into_bytes()]);
}

#[test]
fn the_budget_drops_the_least_likely_spellings_first() {
    // Room for the plain form and one more: the all-escaped spelling of a few characters
    // is a uniform one, kept before any combination.
    let mut tight = Patterns::new(3, 1_000);
    tight.require(TRICKY.as_bytes().to_vec());
    add_encoded(&[TRICKY.as_bytes().to_vec()], &mut tight);
    let list = tight.into_vec();
    assert_eq!(list.len(), 3);
    assert!(
        list.iter().any(|p| p == br"abc\u002bdef\/ghi\u003djkl")
            || list.iter().any(|p| p == b"abc%2Bdef%2Fghi%3Djkl")
    );
}

#[test]
fn a_set_of_secrets_is_built_once_and_reused() {
    let secrets = ["cache-test-secret-one", "Bearer cache-test-secret-two"];
    let first = Matcher::for_secrets(&secrets).unwrap().expect("a matcher");
    let again = Matcher::for_secrets(&secrets).unwrap().expect("a matcher");
    assert!(Arc::ptr_eq(&first, &again));
    let other = Matcher::for_secrets(&["cache-test-secret-three"])
        .unwrap()
        .expect("a matcher");
    assert!(!Arc::ptr_eq(&first, &other));
}

#[test]
fn a_very_long_body_of_tiny_chunks_is_scrubbed_in_bounded_time() {
    let secret = "tok+en/with=specials!and*more";
    let mut body = vec![b'x'; 200_000];
    body.extend_from_slice(secret.as_bytes());
    body.extend_from_slice(&vec![b'y'; 1_000]);
    let chunks: Vec<&[u8]> = body.chunks(7).collect();
    let started = Instant::now();
    let out = run(&[secret], &chunks);
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(out.len(), 200_000 + marker().len() + 1_000);
}

#[test]
fn a_matcher_that_cannot_be_built_is_an_error_not_nothing_to_scrub() {
    let patterns = vec![b"some-secret-value".to_vec()];
    let failed = Matcher::from_patterns_with(&patterns, |_| None);
    assert!(matches!(failed, Err(MatcherUnavailable)));
    // No patterns is still "nothing to scrub", and the builder is not even asked.
    let none = Matcher::from_patterns_with(&[], |_| panic!("no patterns, no build"));
    assert!(matches!(none, Ok(None)));
    let built = Matcher::from_patterns_with(&patterns, Matcher::build_automaton);
    assert!(matches!(built, Ok(Some(_))));
}

#[test]
fn the_relay_refuses_a_response_it_cannot_scrub() {
    let Err(refusal) = super::matcher_or_refusal(Err(MatcherUnavailable)) else {
        panic!("a refusal")
    };
    assert_eq!(refusal.status(), http::StatusCode::BAD_GATEWAY);
    assert_eq!(
        refusal.extensions().get::<ReasonCode>().map(|r| r.0),
        Some("response_scrub_unsupported")
    );
    // A matcher or nothing to scrub passes through.
    assert!(matches!(super::matcher_or_refusal(Ok(None)), Ok(None)));
}

#[test]
fn a_failed_build_is_not_cached_and_the_next_call_builds_again() {
    let cache = Mutex::new(Cache::new());
    let key = [7u8; 32];
    let now = Instant::now();
    let failed = cached(&cache, now, key, || Err(MatcherUnavailable));
    assert!(matches!(failed, Err(MatcherUnavailable)));
    assert!(cache.lock().unwrap().is_empty());
    let nothing = cached(&cache, now, key, || Ok(None));
    assert!(matches!(nothing, Ok(None)));
    assert!(cache.lock().unwrap().is_empty());
}

fn a_matcher(secret: &str) -> Matcher {
    Matcher::build(&[secret]).unwrap().expect("a matcher")
}

#[test]
fn an_expired_entry_is_dropped_when_another_set_hits_the_cache() {
    let cache = Mutex::new(Cache::new());
    let start = Instant::now();
    let (old, live) = ([1u8; 32], [2u8; 32]);
    cached(&cache, start, old, || {
        Ok(Some(a_matcher("old-secret-value")))
    })
    .unwrap();
    let later = start + Duration::from_secs(50);
    cached(&cache, later, live, || {
        Ok(Some(a_matcher("live-secret-value")))
    })
    .unwrap();
    assert_eq!(cache.lock().unwrap().len(), 2);
    // 70 s after `old` was built and 20 s after `live`: a hit on `live` sweeps `old` out.
    let hit = cached(&cache, start + Duration::from_secs(70), live, || {
        panic!("a live entry is reused, not rebuilt")
    });
    assert!(matches!(hit, Ok(Some(_))));
    let held = cache.lock().unwrap();
    assert!(held.contains_key(&live));
    assert!(!held.contains_key(&old));
}

#[test]
fn an_expired_entry_is_rebuilt_not_reused() {
    let cache = Mutex::new(Cache::new());
    let start = Instant::now();
    let key = [3u8; 32];
    let first = cached(&cache, start, key, || {
        Ok(Some(a_matcher("some-secret-value")))
    })
    .unwrap()
    .unwrap();
    let after = start + Duration::from_secs(61);
    let second = cached(&cache, after, key, || {
        Ok(Some(a_matcher("some-secret-value")))
    })
    .unwrap()
    .unwrap();
    assert!(!Arc::ptr_eq(&first, &second));
    assert_eq!(cache.lock().unwrap().len(), 1);
}

#[test]
fn the_cache_holds_at_most_its_maximum() {
    let cache = Mutex::new(Cache::new());
    let now = Instant::now();
    for i in 0..40u8 {
        cached(&cache, now, [i; 32], || {
            Ok(Some(a_matcher("some-secret-value")))
        })
        .unwrap();
        assert!(cache.lock().unwrap().len() <= 32);
    }
}
