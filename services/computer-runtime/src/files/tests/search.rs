use super::*;
use crate::files::parse::Search;
use crate::files::search::{glob_regex, MAX_GREP_FILES, MAX_SCANNED};
use crate::settings::{Change, SettingsStore};

/// Stores `bytes` at `path` of the agent's folder with a matching size.
fn put(e: &Env, path: &str, bytes: &[u8]) {
    let key = format!("k/{path}");
    e.objects.insert(&key, bytes, "text/plain");
    let size = i64::try_from(bytes.len()).unwrap();
    e.files
        .insert(USER, &format!("agents/{AGENT}/{path}"), &key, size);
}

fn text(v: &Value) -> Vec<&str> {
    v["text"].as_str().unwrap().lines().collect()
}

#[test]
fn search_calls_parse_with_defaults_and_caps() {
    let a = |tool: &str, args: Value| action_of(&format!("files@1:{tool}"), &args);
    let search = |pattern: &str, ignore_case, max_results| Search {
        path: String::new(),
        pattern: pattern.into(),
        ignore_case,
        max_results,
    };
    assert_eq!(
        a("grep", json!({"pattern": "x"})),
        Some(Action::Grep(search("x", false, 50)))
    );
    assert_eq!(
        a(
            "grep",
            json!({"pattern": "x", "ignore_case": true, "max_results": 999})
        ),
        Some(Action::Grep(search("x", true, 100)))
    );
    assert_eq!(
        a("glob", json!({"pattern": "*", "max_results": 999})),
        Some(Action::Glob(search("*", false, 200)))
    );
    assert!(a("grep", json!({})).is_none());
    assert!(a("grep", json!({"pattern": "x", "max_results": 0})).is_none());
    assert!(a("grep", json!({"pattern": "x", "max_results": 1.5})).is_none());
    assert!(a("grep", json!({"pattern": "x", "ignore_case": "yes"})).is_none());
    assert!(a("glob", json!({"pattern": "x", "ignore_case": true})).is_none());
}

#[test]
fn globs_match_within_and_across_folders() {
    let m = |glob: &str, path: &str| regex::Regex::new(&glob_regex(glob)).unwrap().is_match(path);
    assert!(m("*.md", "a.md"));
    assert!(!m("*.md", "d/a.md"));
    assert!(m("**/*.md", "a.md"));
    assert!(m("**/*.md", "d/e/a.md"));
    assert!(m("d/**", "d/e/a.md"));
    assert!(m("a?.txt", "ab.txt"));
    assert!(!m("a?.txt", "a/.txt"));
    assert!(m("a+(b).txt", "a+(b).txt"));
    assert!(!m("a.txt", "abtxt"));
}

#[tokio::test]
async fn glob_returns_matching_paths_under_the_folder() {
    let e = env();
    put(&e, "notes/a.md", b"");
    put(&e, "notes/sub/b.md", b"");
    put(&e, "notes/c.txt", b"");
    put(&e, "top.md", b"");
    let top = e.call("glob", json!({"pattern": "*.md"})).await;
    assert_eq!(text(&top), ["top.md"]);
    let deep = e
        .call("glob", json!({"path": "notes", "pattern": "**/*.md"}))
        .await;
    assert_eq!(text(&deep), ["notes/a.md", "notes/sub/b.md"]);
    assert_eq!(deep["scanned"], 3);
}

#[tokio::test]
async fn grep_matches_lines_and_ignores_case_on_request() {
    let e = env();
    put(&e, "a.txt", b"one Needle\ntwo\nneedle three");
    put(&e, "b.txt", b"nothing");
    let exact = e.call("grep", json!({"pattern": "needle"})).await;
    assert_eq!(text(&exact), ["a.txt:3: needle three"]);
    let any = e
        .call("grep", json!({"pattern": "needle", "ignore_case": true}))
        .await;
    assert_eq!(text(&any), ["a.txt:1: one Needle", "a.txt:3: needle three"]);
    assert_eq!(any["scanned"], 2);
    let bad = e.call("grep", json!({"pattern": "("})).await;
    assert_eq!(bad, json!({"error": "invalid_pattern"}));
}

#[tokio::test]
async fn grep_skips_binary_and_oversized_files_and_trims_lines() {
    let e = env();
    put(&e, "bin.dat", b"needle\0");
    put(&e, "latin.txt", b"needle \xff");
    e.objects.insert("big", b"needle", "text/plain");
    let over = i64::try_from(MAX_FETCH_BYTES).unwrap() + 1;
    e.files
        .insert(USER, &format!("agents/{AGENT}/big.txt"), "big", over);
    let long = format!("needle{}", "x".repeat(300));
    put(&e, "long.txt", long.as_bytes());
    let got = e.call("grep", json!({"pattern": "needle"})).await;
    let lines = text(&got);
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0], format!("long.txt:1: {}", &long[..200]));
}

#[tokio::test]
async fn results_are_capped_with_a_cut_note() {
    let e = env();
    put(&e, "many.txt", "hit\n".repeat(120).as_bytes());
    let grep = e.call("grep", json!({"pattern": "hit"})).await;
    let lines = text(&grep);
    assert_eq!(lines.len(), 51);
    assert_eq!(lines[50], "[70 more matches not shown]");
    for i in 0..60 {
        put(&e, &format!("g/f{i:02}.md"), b"");
    }
    let glob = e
        .call(
            "glob",
            json!({"path": "g/", "pattern": "*.md", "max_results": 7}),
        )
        .await;
    let lines = text(&glob);
    assert_eq!(lines[..2], ["g/f00.md", "g/f01.md"]);
    assert_eq!(lines[7], "[53 more not shown]");
}

/// Asserts `v`'s text fits [`MAX_READ_CHARS`] with less than one more line of room, ends with
/// the note `[N more <what>not shown]` counting all `total` results not shown, and shows only
/// whole result lines (`whole`).
fn assert_cut_whole(v: &Value, total: usize, what: &str, whole: impl Fn(&str) -> bool) {
    let all = v["text"].as_str().unwrap().chars().count();
    assert!(all <= MAX_READ_CHARS && all > MAX_READ_CHARS - 250, "{all}");
    let lines = text(v);
    let (note, shown) = lines.split_last().unwrap();
    assert_eq!(
        *note,
        format!("[{} more {what}not shown]", total - shown.len())
    );
    assert!(shown.iter().all(|l| whole(l)), "{shown:?}");
}

#[tokio::test]
async fn the_cut_note_survives_the_char_cap() {
    let e = env();
    let line = format!("hit{}", "é".repeat(197));
    put(&e, "many.txt", format!("{line}\n").repeat(120).as_bytes());
    let grep = e.call("grep", json!({"pattern": "hit"})).await;
    assert_cut_whole(&grep, 120, "matches ", |l| {
        l.ends_with(&format!(": {line}"))
    });
    let name = "n".repeat(45);
    for i in 0..300 {
        put(&e, &format!("g/{name}{i:03}.md"), b"");
    }
    let glob = e
        .call(
            "glob",
            json!({"path": "g", "pattern": "*.md", "max_results": 200}),
        )
        .await;
    let path_chars = "g/".len() + 45 + "000.md".len();
    assert_cut_whole(&glob, 300, "", |l| l.chars().count() == path_chars);
}

#[tokio::test]
async fn grep_fetches_and_glob_scans_a_bounded_number_of_files() {
    let e = env();
    for i in 0..=MAX_GREP_FILES {
        put(&e, &format!("f{i:04}.txt"), b"hit");
    }
    let grep = e.call("grep", json!({"pattern": "hit"})).await;
    let note = format!("[{} more matches not shown]", MAX_GREP_FILES - 50);
    assert_eq!(text(&grep).last().copied(), Some(note.as_str()));
    for i in MAX_GREP_FILES..MAX_SCANNED + 5 {
        e.files
            .insert(USER, &format!("agents/{AGENT}/n{i:04}"), "none", 0);
    }
    let glob = e.call("glob", json!({"pattern": "*"})).await;
    assert_eq!(glob["scanned"], MAX_SCANNED);
}

#[tokio::test]
async fn shared_root_searches_follow_the_shared_settings() {
    let e = env();
    e.objects.insert("k0", b"root needle", "text/plain");
    e.files.insert(USER, "notes/r.txt", "k0", 11);
    let root = e
        .call("grep", json!({"path": "/", "pattern": "needle"}))
        .await;
    assert_eq!(text(&root), ["/notes/r.txt:1: root needle"]);
    let glob = e
        .call("glob", json!({"path": "/notes", "pattern": "*.txt"}))
        .await;
    assert_eq!(text(&glob), ["/notes/r.txt"]);
    let change = Change {
        isolated: true,
        shared_enabled: false,
        expected_version: 0,
        ..Change::default()
    };
    e.settings.save(USER, AGENT, &change, T0).await.unwrap();
    for tool in ["grep", "glob"] {
        let got = e.call(tool, json!({"path": "/", "pattern": "x"})).await;
        assert_eq!(got, json!({"error": PATH_OUTSIDE}), "{tool}");
    }
}

#[tokio::test]
async fn search_paths_cannot_leave_the_agent_folder() {
    let e = env();
    e.files
        .insert(USER, &format!("agents/{OTHER_AGENT}/s.txt"), "k", 1);
    for path in [
        format!("../{OTHER_AGENT}"),
        "a/../..".into(),
        "%2e%2e/x".into(),
    ] {
        for tool in ["grep", "glob"] {
            let got = e.call(tool, json!({"path": path, "pattern": "x"})).await;
            assert_eq!(got, json!({"error": PATH_OUTSIDE}), "{tool} {path}");
        }
    }
}
