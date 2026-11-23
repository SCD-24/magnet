//! Tests of `read_page`: argument and URL validation, the Markdown window, the conversion of a
//! dumped DOM, and the units with the temporary profile always removed.

use std::sync::Arc;

use super::input::CONTENT_TYPE_JSON;
use super::read_page::{
    chromium_argv, parse, url_ok, window, DirGuard, ReadPage, AGENT_PROFILE_DIR,
    READ_PAGE_DIR_PREFIX, READ_PAGE_MAX_CHARS, READ_PAGE_URL_MAX_BYTES, SINGLETON_FILES,
};
use super::read_page_markdown::{page_of, MAX_DOM_DEPTH};
use super::session_tests::{healthy_host, running, strings, TestManager, AGENT, USER};
use crate::error::DesktopError;
use crate::host::{Cmd, FakeHost, LimitedReply};
use serde_json::Value;

const UNIT: &str = "systemd-run --unit=magnet-read-page-";
const URL: &str = "https://example.com/app";

/// What `chromium --dump-dom` prints for a page whose article was built by its script: the
/// script is still in the DOM, next to what it rendered.
const RENDERED_DOM: &str = r#"<!DOCTYPE html><html><head><title>  Rendered
 App </title><style>p{color:red}</style></head><body>
<nav><a href="/home">Home nav link</a></nav>
<div id="root"><article><h1>Rendered heading</h1>
<p>This paragraph was inserted by JavaScript after load, and it is long enough to count as the main content of the page for the readability scoring.</p>
<ul><li>first item</li><li>second item</li></ul>
<p>See <a href="https://example.com/docs">the docs</a>.</p></article></div>
<aside>Sidebar promo</aside><footer>Footer text</footer>
<script>document.getElementById('root').innerHTML = '<article>secret script text</article>';</script>
</body></html>"#;

fn args(url: &str, offset: &str, max_chars: &str, use_login: &str) -> Vec<String> {
    strings(&[url, offset, max_chars, use_login])
}

#[test]
fn only_absolute_http_and_https_urls_with_a_host_are_accepted() {
    for ok in [
        "https://example.com",
        "http://example.com/a?b#c",
        "HTTPS://Example.com",
    ] {
        assert!(url_ok(ok), "{ok}");
    }
    let long = format!(
        "https://example.com/{}",
        "a".repeat(READ_PAGE_URL_MAX_BYTES)
    );
    for bad in [
        "file:///etc/passwd",
        "chrome://settings",
        "data:text/html,<b>x</b>",
        "javascript:alert(1)",
        "javascript://example.com/%0aalert(1)",
        "ftp://example.com",
        "https://",
        "https:///path",
        "example.com",
        "-https://example.com",
        "https://example.com/a b",
        "https://example.com/\n",
        long.as_str(),
    ] {
        assert!(!url_ok(bad), "{bad}");
    }
}

#[test]
fn parse_takes_the_codec_shape_and_clamps_the_numbers() {
    let page = parse(&args(URL, "0", "6000", "false")).unwrap();
    let want = ReadPage {
        url: URL.into(),
        offset: 0,
        max_chars: 6000,
        use_login: false,
    };
    assert_eq!(page, want);
    assert!(parse(&args(URL, "3", "1", "true")).unwrap().use_login);
    let big = parse(&args(URL, "99999999999999999999999", "99999", "false")).unwrap();
    assert_eq!(
        (big.offset, big.max_chars),
        (usize::MAX, READ_PAGE_MAX_CHARS)
    );
    assert_eq!(parse(&args(URL, "0", "0", "false")).unwrap().max_chars, 1);
}

#[test]
fn parse_refuses_a_bad_url_a_bad_number_flag_or_arity() {
    for bad in [
        args("file:///etc/passwd", "0", "6000", "false"),
        args(URL, "", "6000", "false"),
        args(URL, "-1", "6000", "false"),
        args(URL, "0", "6k", "false"),
        args(URL, "0", "6000", ""),
        args(URL, "0", "6000", "yes"),
        strings(&[URL]),
    ] {
        let refused = matches!(parse(&bad), Err(DesktopError::InvalidArgument(_)));
        assert!(refused, "{bad:?}");
    }
}

#[test]
fn window_slices_by_characters_and_points_at_the_next_offset() {
    let w = window("abcdef", 2, 3);
    assert_eq!(
        (w.text.as_str(), w.total_chars, w.next_offset),
        ("cde", 6, Some(5))
    );
    let last = window("abcdef", 5, 3);
    assert_eq!((last.text.as_str(), last.next_offset), ("f", None));
    let past = window("abcdef", usize::MAX, 3);
    assert_eq!(
        (past.text.as_str(), past.total_chars, past.next_offset),
        ("", 6, None)
    );
    let wide = window("äöüß", 1, 2);
    assert_eq!(
        (wide.text.as_str(), wide.total_chars, wide.next_offset),
        ("öü", 4, Some(3))
    );
}

#[test]
fn a_rendered_dom_becomes_the_markdown_of_its_main_content() {
    let page = page_of(RENDERED_DOM).unwrap();
    assert_eq!(page.title, "Rendered App");
    let md = &page.markdown;
    assert!(md.starts_with("# Rendered heading"), "{md}");
    assert!(md.contains("inserted by JavaScript after load"), "{md}");
    assert!(
        md.contains("first item") && md.contains("second item"),
        "{md}"
    );
    assert!(md.contains("[the docs](https://example.com/docs)"), "{md}");
    for gone in [
        "secret script text",
        "Home nav link",
        "Sidebar promo",
        "Footer text",
        "color:red",
    ] {
        assert!(!md.contains(gone), "{gone} in {md}");
    }
}

#[test]
fn without_a_landmark_the_block_with_the_most_paragraph_text_is_taken() {
    let story = "A sentence of the story that keeps going. ".repeat(5);
    let dom = format!(
        "<html><body><div><p>short menu</p></div><div><p>{story}</p><p>{story}</p></div></body></html>"
    );
    let md = page_of(&dom).unwrap().markdown;
    assert!(
        md.contains("story that keeps going") && !md.contains("short menu"),
        "{md}"
    );
}

#[test]
fn a_dom_nested_past_the_cap_is_refused_and_one_at_the_cap_converts() {
    let nest = |n: usize| format!("{}text{}", "<div>".repeat(n), "</div>".repeat(n));
    // html and body are two levels; text adds one more.
    let at_cap = format!("<html><body>{}</body></html>", nest(MAX_DOM_DEPTH - 3));
    assert!(page_of(&at_cap).unwrap().markdown.contains("text"));
    let too_deep = format!("<html><body>{}</body></html>", nest(MAX_DOM_DEPTH));
    assert!(matches!(
        page_of(&too_deep),
        Err(DesktopError::InvalidArgument(_))
    ));
}

/// The temporary profile of the run, read off Chromium's `--user-data-dir`.
fn profile_dir(calls: &[Cmd]) -> String {
    let dump = unit_of(calls, "dump").unwrap();
    let flag = dump
        .args
        .iter()
        .find_map(|a| a.strip_prefix("--user-data-dir="));
    flag.unwrap().to_string()
}

/// The argv after `--` of the unit of `step`.
fn step_argv(calls: &[Cmd], step: &str) -> Option<Vec<String>> {
    let unit = unit_of(calls, step)?;
    let at = unit.args.iter().position(|a| a == "--").unwrap();
    Some(unit.args[at + 1..].to_vec())
}

fn rendered() -> LimitedReply {
    LimitedReply {
        stdout: RENDERED_DOM.as_bytes().to_vec(),
        ..LimitedReply::default()
    }
}

/// Runs a `read_page` of [`RENDERED_DOM`]; the manager, the calls it made and its JSON result.
async fn read(offset: &str, max_chars: &str, use_login: &str) -> (TestManager, Vec<Cmd>, Value) {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    host.reply_limited(&format!("{UNIT}dump-"), rendered());
    let input = args(URL, offset, max_chars, use_login);
    let out = m.agent_input(AGENT, 3, "read_page", &input).await.unwrap();
    assert_eq!(out.content_type, CONTENT_TYPE_JSON);
    let json = serde_json::from_slice(&out.result).unwrap();
    (m, host.calls()[before..].to_vec(), json)
}

fn unit_of<'a>(calls: &'a [Cmd], step: &str) -> Option<&'a Cmd> {
    calls
        .iter()
        .find(|c| c.line().starts_with(&format!("{UNIT}{step}-")))
}

#[tokio::test]
async fn read_page_returns_the_window_it_was_asked_for() {
    let (_m, _, json) = read("2", "10", "false").await;
    let full = page_of(RENDERED_DOM).unwrap().markdown;
    assert_eq!(json["title"], "Rendered App");
    assert_eq!(json["final_url"], URL);
    let want: String = full.chars().skip(2).take(10).collect();
    assert_eq!(json["markdown"], want);
    assert_eq!(json["total_chars"], full.chars().count());
    assert_eq!(json["next_offset"], 12);
}

#[tokio::test]
async fn read_page_renders_headless_as_the_agent_and_removes_the_fresh_profile() {
    let (m, calls, _) = read("0", "6000", "false").await;
    let dir = profile_dir(&calls);
    assert!(
        dir.starts_with(&format!("{}/{READ_PAGE_DIR_PREFIX}", m.home(USER))),
        "{dir}"
    );
    let mkdir = strings(&["mkdir", "-m", "0700", "--", &dir]);
    assert_eq!(step_argv(&calls, "mkdir").unwrap(), mkdir);
    assert_eq!(step_argv(&calls, "dump").unwrap(), chromium_argv(&dir, URL));
    assert_eq!(step_argv(&calls, "copy"), None);
    let clean = strings(&["rm", "-rf", "--one-file-system", "--", &dir]);
    assert_eq!(step_argv(&calls, "clean").unwrap(), clean);
    let dump = unit_of(&calls, "dump").unwrap();
    let sandbox = [
        format!("--uid={USER}"),
        "ProtectHome=tmpfs".into(),
        "NoNewPrivileges=yes".into(),
    ];
    for prop in sandbox {
        assert!(dump.args.contains(&prop), "{prop}");
    }
    let shell_or_display = |a: &String| a == "/bin/sh" || a.starts_with("Environment=DISPLAY");
    assert!(!dump.args.iter().any(shell_or_display));
    assert!(calls.last().is_some_and(is_clean));
}

#[test]
fn chromium_takes_the_url_as_its_own_last_argument_through_the_relay() {
    let argv = chromium_argv("/home/a/.p", "https://example.com/?q=$(id);x");
    assert_eq!(argv[0], "chromium");
    assert_eq!(argv.last().unwrap(), "https://example.com/?q=$(id);x");
    for flag in ["--headless=new", "--dump-dom", "--user-data-dir=/home/a/.p"] {
        assert!(argv.iter().any(|a| a == flag), "{flag}");
    }
    assert!(argv
        .iter()
        .any(|a| a == "--proxy-server=http://127.0.0.1:3128"));
}

#[tokio::test]
async fn use_login_copies_the_agent_profile_and_drops_its_locks_before_the_render() {
    let (m, calls, _) = read("0", "6000", "true").await;
    let dir = profile_dir(&calls);
    let profile = format!("{}/{AGENT_PROFILE_DIR}/.", m.home(USER));
    let cp = strings(&["cp", "-a", "--", &profile, &dir]);
    assert_eq!(step_argv(&calls, "copy").unwrap(), cp);
    let locks = SINGLETON_FILES.iter().map(|f| format!("{dir}/{f}"));
    let unlock: Vec<String> = strings(&["rm", "-f", "--"])
        .into_iter()
        .chain(locks)
        .collect();
    assert_eq!(step_argv(&calls, "unlock").unwrap(), unlock);
    let at = |step: &&str| calls.iter().position(|c| Some(c) == unit_of(&calls, step));
    let order: Vec<Option<usize>> = ["mkdir", "copy", "unlock", "dump", "clean"]
        .iter()
        .map(at)
        .collect();
    assert!(order.iter().all(Option::is_some), "{order:?}");
    assert!(order.windows(2).all(|w| w[0] < w[1]), "{order:?}");
}

/// Runs a `read_page` whose step `step` answers `reply` and returns the error and the calls.
async fn failing(step: &str, reply: LimitedReply, use_login: &str) -> (DesktopError, Vec<Cmd>) {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    host.reply_limited(&format!("{UNIT}{step}-"), reply);
    let err = m
        .agent_input(AGENT, 3, "read_page", &args(URL, "0", "6000", use_login))
        .await
        .unwrap_err();
    (err, host.calls()[before..].to_vec())
}

fn is_clean(c: &Cmd) -> bool {
    c.line().starts_with(&format!("{UNIT}clean-"))
}

#[tokio::test]
async fn the_profile_is_removed_when_the_render_fails_or_times_out() {
    let exits = LimitedReply {
        status: 1,
        ..LimitedReply::default()
    };
    let (err, calls) = failing("dump", exits, "true").await;
    assert!(
        matches!(err, DesktopError::CommandFailed { status: 1, .. }),
        "{err}"
    );
    assert!(calls.last().is_some_and(is_clean));
    let hangs = LimitedReply {
        hangs: true,
        ..LimitedReply::default()
    };
    let (err, calls) = failing("dump", hangs, "false").await;
    assert!(err.to_string().contains("timed out"), "{err}");
    assert!(calls.iter().any(|c| c
        .line()
        .starts_with("systemctl stop magnet-read-page-dump-")));
    assert!(calls.last().is_some_and(is_clean));
}

#[tokio::test]
async fn the_profile_is_removed_when_preparing_it_fails() {
    for step in ["mkdir", "copy"] {
        let exits = LimitedReply {
            status: 1,
            ..LimitedReply::default()
        };
        let (_, calls) = failing(step, exits, "true").await;
        assert_eq!(step_argv(&calls, "dump"), None, "{step}");
        assert!(calls.last().is_some_and(is_clean), "{step}");
    }
}

#[tokio::test]
async fn a_dropped_guard_still_removes_the_profile() {
    let host = Arc::new(FakeHost::new());
    let rm = Cmd::new("rm", ["-rf", "--", "/home/a/.magnet-read-page-x"]);
    drop(DirGuard::new(host.clone(), rm.clone()));
    tokio::task::yield_now().await;
    assert_eq!(host.calls(), vec![rm.clone()]);
    DirGuard::new(host.clone(), rm.clone()).remove().await;
    tokio::task::yield_now().await;
    assert_eq!(
        host.calls(),
        vec![rm.clone(), rm],
        "removed once, not again on drop"
    );
}
