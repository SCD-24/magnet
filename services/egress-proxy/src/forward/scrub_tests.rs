//! The body scrubber: whole, split and derived secrets, and the stream wrapper.

use bytes::Bytes;
use futures_util::StreamExt;

use super::scrub::{scrub_stream, BodyScrubber, MARKER};
use super::BoxError;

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
