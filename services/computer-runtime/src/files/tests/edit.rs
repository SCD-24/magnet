use super::*;
use crate::files::edit::{EDIT_AMBIGUOUS, EDIT_NOT_FOUND, MAX_AMBIGUOUS_LINES};
use crate::files::parse::Edit;

/// Writes `content` at `path` of the agent's folder through `files@1:write`.
async fn written(e: &Env, path: &str, content: &str) -> Value {
    e.call("write", json!({"path": path, "content": content}))
        .await
}

async fn edit(e: &Env, path: &str, old: &str, new: &str) -> Value {
    e.call(
        "edit",
        json!({"path": path, "old_string": old, "new_string": new}),
    )
    .await
}

/// The stored text of `path` in the agent's folder.
fn stored(e: &Env, path: &str) -> String {
    let full = format!("agents/{AGENT}/{path}");
    let file = e.files.files_of(USER).into_iter().find(|f| f.path == full);
    String::from_utf8(e.objects.bytes(&file.unwrap().object_key).unwrap()).unwrap()
}

#[test]
fn edit_calls_parse_like_write() {
    let a = |args: Value| action_of("files@1:edit", &args);
    assert_eq!(
        a(json!({"path": "a.txt", "old_string": "x", "new_string": "", "expected_version": 2})),
        Some(Action::Edit(Edit {
            path: "a.txt".into(),
            old_string: "x".into(),
            new_string: String::new(),
            expected_version: Some(2),
        }))
    );
    assert!(a(json!({"path": "a.txt", "old_string": "", "new_string": "y"})).is_none());
    assert!(a(json!({"path": "a.txt", "old_string": "x"})).is_none());
    let string_version =
        json!({"path": "a", "old_string": "x", "new_string": "y", "expected_version": "1"});
    assert!(a(string_version).is_none());
    assert!(
        a(json!({"path": "a", "old_string": "x", "new_string": "y", "content": "z"})).is_none()
    );
}

#[tokio::test]
async fn an_edit_replaces_the_only_occurrence_and_is_recorded_like_a_write() {
    let e = env();
    written(&e, "a.txt", "one\ntwo\nthree\n").await;
    written(&e, "b.txt", "x").await;
    written(&e, "b.txt", "y").await;
    let write_update = e.files.events().last().unwrap().event_type;
    let before = e.files.events().len();
    let got = edit(&e, "a.txt", "two", "2\n2b").await;
    assert_eq!(got["path"], "a.txt");
    assert_eq!(got["version"], 2);
    assert_eq!(
        (got["start_line"].clone(), got["end_line"].clone()),
        (json!(2), json!(3))
    );
    assert_eq!(got["lines"], json!(["2", "2b"]));
    assert_eq!(stored(&e, "a.txt"), "one\n2\n2b\nthree\n");
    let events = e.files.events();
    assert_eq!(events.len(), before + 1);
    let event = events.last().unwrap();
    assert_eq!(event.event_type, write_update);
    assert_eq!(event.event_type, EVENT_UPDATED);
    assert_eq!(event.payload["path"], format!("agents/{AGENT}/a.txt"));
    assert_eq!(event.payload["version"], 2);
    assert_eq!(e.objects.len(), 2, "the superseded object is discarded");
}

#[tokio::test]
async fn the_changed_lines_are_capped_in_count_and_width() {
    let e = env();
    written(&e, "a.txt", "head\nX\ntail").await;
    let long = "w".repeat(300);
    let new = vec![long.as_str(); 30].join("\n");
    let got = edit(&e, "a.txt", "X", &new).await;
    assert_eq!(
        (got["start_line"].clone(), got["end_line"].clone()),
        (json!(2), json!(31))
    );
    let lines = got["lines"].as_array().unwrap();
    assert_eq!(lines.len(), 20);
    assert!(lines
        .iter()
        .all(|l| l.as_str().unwrap().chars().count() == 200));
}

#[tokio::test]
async fn a_missing_string_shows_the_lines_around_the_closest_one() {
    let e = env();
    written(&e, "a.txt", "alpha\nbeta  gamma\ndelta\nepsilon\nzeta\n").await;
    let got = edit(&e, "a.txt", "delt   a", "D").await;
    assert_eq!(got["error"], EDIT_NOT_FOUND);
    assert_eq!(got["line"], 3);
    let message = got["message"].as_str().unwrap();
    assert!(message.contains("line 3"), "{message}");
    for shown in ["2: beta  gamma", "3: delta", "4: epsilon"] {
        assert!(message.contains(shown), "{message}");
    }
    assert!(
        !message.contains("alpha") && !message.contains("zeta"),
        "{message}"
    );
    let multi = edit(&e, "a.txt", "beta gamma\ndelta", "x").await;
    assert_eq!(
        multi["line"], 2,
        "a two-line string matches from its first line"
    );
    assert_eq!(e.files.files_of(USER)[0].version, 1);
    let first = edit(&e, "a.txt", "alpah", "x").await;
    assert!(first["message"]
        .as_str()
        .unwrap()
        .contains("1: alpha\n2: beta"));
}

#[tokio::test]
async fn a_string_found_more_than_once_is_ambiguous() {
    let e = env();
    written(&e, "a.txt", "x\ny\nx\nx\n").await;
    let got = edit(&e, "a.txt", "x", "z").await;
    assert_eq!(got["error"], EDIT_AMBIGUOUS);
    assert_eq!(got["count"], 3);
    assert_eq!(got["lines"], json!([1, 3, 4]));
    written(&e, "b.txt", &"q\n".repeat(7)).await;
    let many = edit(&e, "b.txt", "q", "z").await;
    assert_eq!(many["count"], 7);
    assert_eq!(many["lines"].as_array().unwrap().len(), MAX_AMBIGUOUS_LINES);
    assert_eq!(stored(&e, "a.txt"), "x\ny\nx\nx\n");
}

#[tokio::test]
async fn overlapping_occurrences_are_ambiguous() {
    let e = env();
    written(&e, "a.txt", "aXaXa").await;
    let got = edit(&e, "a.txt", "aXa", "b").await;
    assert_eq!(got["error"], EDIT_AMBIGUOUS);
    assert_eq!(got["count"], 2);
    assert_eq!(got["lines"], json!([1, 1]));
    written(&e, "b.txt", "éé\néé").await;
    let multi = edit(&e, "b.txt", "é", "e").await;
    assert_eq!(
        (multi["count"].clone(), multi["lines"].clone()),
        (json!(4), json!([1, 1, 2, 2]))
    );
    assert_eq!(stored(&e, "a.txt"), "aXaXa");
}

#[tokio::test]
async fn a_trailing_newline_does_not_count_as_a_changed_line() {
    let e = env();
    written(&e, "a.txt", "a\nb\nc\n").await;
    let got = edit(&e, "a.txt", "b\n", "B\n").await;
    assert_eq!(
        (got["start_line"].clone(), got["end_line"].clone()),
        (json!(2), json!(2))
    );
    assert_eq!(got["lines"], json!(["B"]));
    assert_eq!(stored(&e, "a.txt"), "a\nB\nc\n");
}

#[tokio::test]
async fn expected_version_is_a_compare_and_swap() {
    let e = env();
    written(&e, "a.txt", "one").await;
    let args = |v: i32| json!({"path": "a.txt", "old_string": "one", "new_string": "two", "expected_version": v});
    assert_eq!(e.call("edit", args(5)).await["error"], "version_conflict");
    assert_eq!(e.call("edit", args(0)).await["error"], "version_conflict");
    assert_eq!(stored(&e, "a.txt"), "one");
    assert_eq!(e.call("edit", args(1)).await["version"], 2);
    assert_eq!(stored(&e, "a.txt"), "two");
}

#[tokio::test]
async fn missing_oversized_and_binary_files_are_expected_failures() {
    let e = env();
    assert_eq!(edit(&e, "none.txt", "a", "b").await["error"], "not_found");
    let big = i64::try_from(MAX_WRITE_BYTES + 1).unwrap();
    e.files
        .insert(USER, &format!("agents/{AGENT}/big.txt"), "kbig", big);
    assert_eq!(edit(&e, "big.txt", "a", "b").await["error"], "too_large");
    e.objects
        .insert("kbin", &[0xff, 0xfe, b'a'], "application/octet-stream");
    e.files
        .insert(USER, &format!("agents/{AGENT}/bin.dat"), "kbin", 3);
    assert_eq!(edit(&e, "bin.dat", "a", "b").await["error"], "not_text");
    let full = format!("{}b", "a".repeat(MAX_WRITE_BYTES - 1));
    written(&e, "full.txt", &full).await;
    assert_eq!(edit(&e, "full.txt", "b", "bb").await["error"], "too_large");
    assert_eq!(stored(&e, "full.txt"), full);
    assert_eq!(e.objects.len(), 2, "no object is left behind");
}

#[tokio::test]
async fn an_edit_never_reaches_another_agents_folder_or_uploads() {
    let e = env();
    e.objects.insert("k", b"secret", "text/plain");
    let theirs = format!("agents/{OTHER_AGENT}/secret.txt");
    let upload = format!("uploads/{USER}/01ARZ3NDEKTSV4RRFFQ69G5FB0-secret.txt");
    for path in [theirs.as_str(), upload.as_str(), "agents"] {
        e.files.insert(USER, path, "k", 6);
    }
    let sibling = format!("../{OTHER_AGENT}/secret.txt");
    let (root_theirs, root_upload) = (format!("/{theirs}"), format!("/{upload}"));
    let climb = format!("/agents/{AGENT}/../{OTHER_AGENT}/secret.txt");
    for p in [
        sibling.as_str(),
        root_theirs.as_str(),
        root_upload.as_str(),
        climb.as_str(),
        "/agents",
        "/uploads",
        "%2e%2e/x",
        "a/../../b",
        "a\\b",
    ] {
        assert_eq!(
            edit(&e, p, "secret", "x").await["error"],
            PATH_OUTSIDE,
            "{p}"
        );
    }
    assert_eq!(edit(&e, &theirs, "secret", "x").await["error"], "not_found");
    assert!(e.files.files_of(USER).iter().all(|f| f.version == 1));
    assert_eq!(e.objects.bytes("k").unwrap(), b"secret");
}

/// `/rooms/<ROOM>/<name>`, in a room `AGENT` of `e` is made a member of.
fn in_room(e: &Env, name: &str) -> String {
    e.files.rooms().join(USER, AGENT, super::access::ROOM);
    format!("/rooms/{}/{name}", super::access::ROOM)
}

#[tokio::test]
async fn a_room_edit_is_recorded_like_a_room_write() {
    let e = env();
    let notes = in_room(&e, "notes.txt");
    written(&e, &notes, "one two").await;
    let got = edit(&e, &notes, "two", "2").await;
    assert_eq!(got["path"], notes, "{got}");
    assert_eq!(got["version"], 2);
    let event = e.files.events().last().unwrap().clone();
    assert_eq!(event.event_type, EVENT_UPDATED);
    assert_eq!(event.payload["path"], notes[1..]);
    let file = e
        .files
        .files_of(USER)
        .into_iter()
        .find(|f| f.path == notes[1..]);
    let bytes = e.objects.bytes(&file.unwrap().object_key).unwrap();
    assert_eq!(bytes, b"one 2");
    written(&e, "a.txt", "x").await;
    let own = edit(&e, &format!("/agents/{AGENT}/a.txt"), "x", "y").await;
    assert_eq!(
        own["path"], "a.txt",
        "the own folder through '/' is the relative path"
    );
    assert_eq!(stored(&e, "a.txt"), "y");
}

#[tokio::test]
async fn a_room_edit_follows_the_shared_files_gate() {
    use crate::settings::{Change, SettingsStore};
    let e = env();
    let n = in_room(&e, "n.md");
    written(&e, &n, "x").await;
    let isolated = Change {
        isolated: true,
        shared_enabled: false,
        expected_version: 0,
        ..Change::default()
    };
    e.settings.save(USER, AGENT, &isolated, T0).await.unwrap();
    assert_eq!(edit(&e, &n, "x", "y").await, json!({"error": PATH_OUTSIDE}));
    assert!(e.files.files_of(USER).iter().all(|f| f.version == 1));
}

/// An environment whose agent may keep `agent_quota` bytes and whose user may keep `user_quota`.
fn env_limited(agent_quota: i64, user_quota: i64) -> Env {
    let mut e = env();
    e.svc = FileActions::new(
        e.actions.clone(),
        e.files.clone(),
        Some(e.objects.clone()),
        e.control.clone(),
        Arc::new(FakeClock::new(T0)),
        e.settings.clone(),
        FileLimits {
            agent_quota,
            user_quota,
        },
    );
    e
}

#[tokio::test]
async fn a_room_edit_counts_against_the_user_quota() {
    let e = env_limited(5, 1000);
    e.files.insert(USER, "big.bin", "k", 980);
    let a = in_room(&e, "a.txt");
    // Ten bytes in a room: over the agent quota, within the user quota.
    assert_eq!(written(&e, &a, "0123456789").await["version"], 1);
    let over = edit(&e, &a, "9", "9abcdefghijk").await;
    assert_eq!(over["error"], "quota_exceeded", "{over}");
    let fit = edit(&e, &a, "9", "9abcdefghi").await;
    assert_eq!(fit["version"], 2, "{fit}");
    assert_eq!(e.objects.len(), 1, "the refused edit leaves no object");
}

#[tokio::test]
async fn an_own_folder_edit_keeps_the_agent_quota() {
    let e = env_limited(5, 1000);
    written(&e, "x.txt", "abcd").await;
    assert_eq!(edit(&e, "x.txt", "d", "de").await["version"], 2);
    let own = format!("/agents/{AGENT}/x.txt");
    let over = edit(&e, &own, "e", "ef").await;
    assert_eq!(over["error"], "quota_exceeded", "{over}");
    assert_eq!(stored(&e, "x.txt"), "abcde");
}

/// A store whose deletes fail with a text naming the key, as a careless backend's would.
struct FailingDelete;

#[async_trait::async_trait]
impl ObjectStore for FailingDelete {
    fn put_url(&self, _: &str, _: &str, _: i64, _: i64) -> Result<String, String> {
        Err("unused".into())
    }

    fn get_url(&self, key: &str, _: i64) -> String {
        key.into()
    }

    async fn size(&self, _: &str, _: i64) -> Result<Option<i64>, String> {
        Ok(None)
    }

    async fn delete_object(&self, _: &str, _: i64) -> Result<(), String> {
        Err("object store answered 500".into())
    }
}

#[derive(Clone, Default)]
struct Logged(std::sync::Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Logged {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn a_failed_discard_logs_the_error_and_not_the_object_key() {
    let e = env();
    let key = format!("shared/{USER}/01ARZ3NDEKTSV4RRFFQ69G5FAX");
    let logs = Logged::default();
    let sink = logs.clone();
    let guard = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_writer(move || sink.clone())
            .with_ansi(false)
            .with_max_level(tracing::Level::INFO)
            .finish(),
    );
    e.svc.discard(&FailingDelete, &key).await;
    drop(guard);
    let text = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
    assert!(text.contains(" WARN "), "{text}");
    assert!(text.contains("object not removed"), "{text}");
    assert!(text.contains("object store answered 500"), "{text}");
    for part in [USER, "shared/", "01ARZ3NDEKTSV4RRFFQ69G5FAX"] {
        assert!(!text.contains(part), "{part:?} in {text}");
    }
}
