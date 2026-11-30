use base64::Engine;

use super::*;
use crate::settings::{Change, SettingsStore};

const PATH: &str = "uploads/01ARZ3NDEKTSV4RRFFQ69G5FAV/01ARZ3NDEKTSV4RRFFQ69G5FB0-photo.png";
const REFUSED: &str = "attachment_refused";

fn sha_of(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Stores `bytes` as an uploaded file and returns its pin; not yet on any message.
fn upload(e: &Env, bytes: &[u8], content_type: &str) -> PinnedRef {
    let size = i64::try_from(bytes.len()).unwrap();
    e.objects.insert("up", bytes, content_type);
    e.files.insert(USER, PATH, "up", size);
    e.files.set_content_type(USER, PATH, content_type);
    e.files.set_sha256(USER, PATH, &sha_of(bytes));
    PinnedRef {
        path: PATH.into(),
        version: 1,
        sha256: sha_of(bytes),
    }
}

/// [`upload`], with the pin on the message that started the task.
fn attached(e: &Env, bytes: &[u8], content_type: &str) -> PinnedRef {
    let pin = upload(e, bytes, content_type);
    e.files.attach(USER, AGENT, TASK, pin.clone());
    pin
}

fn args(pin: &PinnedRef) -> Value {
    json!({"path": pin.path, "version": pin.version, "sha256": pin.sha256})
}

fn decoded(v: &Value) -> Vec<u8> {
    decoded_field(v, "data_base64")
}

fn decoded_field(v: &Value, field: &str) -> Vec<u8> {
    let data = v[field].as_str().unwrap();
    base64::engine::general_purpose::STANDARD
        .decode(data)
        .unwrap()
}

#[tokio::test]
async fn a_matching_pin_returns_the_exact_bytes() {
    let e = env();
    let bytes = [0x89, b'P', b'N', b'G', 0, 255, 1];
    let pin = attached(&e, &bytes, "image/png");
    let got = e.call("view", args(&pin)).await;
    assert_eq!(decoded(&got), bytes);
    assert_eq!(got["media_type"], "image/png");
    assert_eq!(got["path"], format!("/{PATH}"));
    assert_eq!(got["version"], 1);
    assert_eq!(got["sha256"], json!(pin.sha256));
    assert_eq!(got["size_bytes"], 7);
}

#[tokio::test]
async fn a_wrong_version_or_hash_is_refused() {
    let e = env();
    let pin = attached(&e, b"bytes", "image/png");
    for (version, sha256) in [(2, pin.sha256.clone()), (1, "a".repeat(64))] {
        let wrong = PinnedRef {
            version,
            sha256,
            ..pin.clone()
        };
        e.files.attach(USER, AGENT, TASK, wrong.clone());
        let got = e.call("view", args(&wrong)).await;
        assert_eq!(got, json!({"error": REFUSED}), "{wrong:?}");
    }
}

#[tokio::test]
async fn a_file_replaced_since_it_was_attached_is_refused() {
    let e = env();
    let pin = attached(&e, b"old", "image/png");
    e.files.set_sha256(USER, PATH, &sha_of(b"new"));
    assert_eq!(e.call("view", args(&pin)).await, json!({"error": REFUSED}));
}

#[tokio::test]
async fn bytes_that_do_not_hash_to_the_pin_are_refused() {
    let e = env();
    let pin = attached(&e, b"good", "image/png");
    e.objects.insert("up", b"evil", "image/png");
    assert_eq!(e.call("view", args(&pin)).await, json!({"error": REFUSED}));
}

#[tokio::test]
async fn a_file_not_on_the_tasks_message_is_refused_whether_or_not_it_exists() {
    let e = env();
    let pin = upload(&e, b"bytes", "image/png");
    assert_eq!(e.call("view", args(&pin)).await, json!({"error": REFUSED}));
    // On another task's message, or another agent's task: still not this task's.
    e.files.attach(USER, AGENT, "another-task", pin.clone());
    e.files.attach(USER, OTHER_AGENT, TASK, pin.clone());
    assert_eq!(e.call("view", args(&pin)).await, json!({"error": REFUSED}));
    let absent = PinnedRef {
        path: "uploads/never/stored.png".into(),
        ..pin
    };
    assert_eq!(
        e.call("view", args(&absent)).await,
        json!({"error": REFUSED})
    );
}

#[tokio::test]
async fn a_reference_on_the_message_but_outside_uploads_is_refused() {
    let e = env();
    let other = format!("agents/{OTHER_AGENT}/secret.txt");
    e.objects.insert("k", b"secret", "text/plain");
    e.files.insert(USER, &other, "k", 6);
    e.files.set_sha256(USER, &other, &sha_of(b"secret"));
    let pin = PinnedRef {
        path: other,
        version: 1,
        sha256: sha_of(b"secret"),
    };
    e.files.attach(USER, AGENT, TASK, pin.clone());
    assert_eq!(e.call("view", args(&pin)).await, json!({"error": REFUSED}));
}

#[tokio::test]
async fn an_isolated_agent_without_shared_files_reads_only_what_its_message_carries() {
    let e = env();
    let change = Change {
        isolated: true,
        shared_enabled: false,
        expected_version: 0,
        ..Change::default()
    };
    e.settings.save(USER, AGENT, &change, T0).await.unwrap();
    let pin = upload(&e, b"bytes", "image/png");
    assert_eq!(e.call("view", args(&pin)).await, json!({"error": REFUSED}));
    e.files.attach(USER, AGENT, TASK, pin.clone());
    assert_eq!(decoded(&e.call("view", args(&pin)).await), b"bytes");
}

#[tokio::test]
async fn an_image_at_the_cap_is_returned_and_one_byte_more_is_a_clear_error() {
    let e = env();
    let at_cap = vec![7u8; MAX_IMAGE_BYTES];
    let pin = attached(&e, &at_cap, "image/jpeg; charset=binary");
    let got = e.call("view", args(&pin)).await;
    assert_eq!(
        got["data_base64"].as_str().unwrap().len(),
        MAX_IMAGE_BASE64_CHARS
    );
    assert_eq!(got["media_type"], "image/jpeg");

    let e = env();
    let over = vec![7u8; MAX_IMAGE_BYTES + 1];
    let pin = attached(&e, &over, "image/png");
    let got = e.call("view", args(&pin)).await;
    assert_eq!(got, json!({"error": "image_too_large"}));
}

#[tokio::test]
async fn text_keeps_the_limits_of_a_text_read() {
    let e = env();
    let body = "é".repeat(MAX_READ_CHARS + 5);
    let pin = attached(&e, body.as_bytes(), "text/plain");
    let got = e.call("view", args(&pin)).await;
    let len = got["text"].as_str().unwrap().chars().count();
    assert!(len < MAX_READ_CHARS && worker_len(&got) <= WORKER_CAP);
    assert_eq!(got["next_offset"], len);
    assert_eq!(got["total_chars"], MAX_READ_CHARS + 5);
    let mut tail = args(&pin);
    tail["offset"] = json!(MAX_READ_CHARS);
    tail["max_chars"] = json!(3);
    assert_eq!(e.call("view", tail).await["text"], "ééé");

    let e = env();
    let big = vec![b'x'; MAX_FETCH_BYTES + 1];
    let pin = attached(&e, &big, "text/plain");
    assert_eq!(
        e.call("view", args(&pin)).await,
        json!({"error": "not_text"})
    );
}

/// What the Agent Worker keeps of one runtime result: this many UTF-16 units of the JSON after
/// markup escaping (its `MAX_COMPUTER_TEXT_CHARS`); the rest is cut.
const WORKER_CAP: usize = 24_000;

/// The length the worker measures against [`WORKER_CAP`].
fn worker_len(result: &Value) -> usize {
    result
        .to_string()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace("[platform]", "&#91;platform]")
        .encode_utf16()
        .count()
}

#[tokio::test]
async fn view_pages_of_heavily_escaped_text_fit_the_worker_cap_and_lose_nothing() {
    let e = env();
    let unit = "\"q\" \\ \n\t\u{1}<a&b> [platform] é漢😀 plain words\r\n";
    let body: String = unit.chars().cycle().take(100_000).collect();
    let pin = attached(&e, body.as_bytes(), "text/plain");
    let (mut seen, mut next) = (String::new(), Some(0));
    while let Some(offset) = next {
        let mut page = args(&pin);
        page["offset"] = json!(offset);
        let got = e.call("view", page).await;
        let len = worker_len(&got);
        assert!(len <= WORKER_CAP, "page at {offset} is cut: {len}");
        seen.push_str(got["text"].as_str().unwrap());
        next = got["next_offset"].as_u64();
        assert!(next.is_none_or(|n| n > offset), "no progress at {offset}");
    }
    assert!(seen == body, "pages do not concatenate to the file");
}

#[tokio::test]
async fn read_and_list_never_reach_uploads() {
    let e = env();
    upload(&e, b"bytes", "text/plain");
    e.objects.insert("k", b"root", "text/plain");
    for path in ["a.txt", "uploads0", "z.txt"] {
        e.files.insert(USER, path, "k", 4);
    }
    let read = e.call("read", json!({"path": format!("/{PATH}")})).await;
    assert_eq!(read, json!({"error": PATH_OUTSIDE}));
    let all = e.call("list", json!({"prefix": "/"})).await;
    let paths: Vec<&str> = all["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, ["/a.txt", "/uploads0", "/z.txt"]);
    let under = e.call("list", json!({"prefix": "/uploads/"})).await;
    assert_eq!(under, json!({"files": [], "next_cursor": null}));
}

#[tokio::test]
async fn a_full_page_past_many_uploads_still_pages_without_naming_one() {
    let e = env();
    for i in 0..LIST_PAGE + 5 {
        e.files.insert(USER, &format!("uploads/{i:04}"), "k", 1);
        e.files.insert(USER, &format!("v{i:04}"), "k", 1);
    }
    let first = e.call("list", json!({"prefix": "/"})).await;
    assert_eq!(first["files"].as_array().unwrap().len(), LIST_PAGE);
    assert_eq!(first["next_cursor"], format!("/v{:04}", LIST_PAGE - 1));
    let cursor = first["next_cursor"].clone();
    let rest = e
        .call("list", json!({"prefix": "/", "cursor": cursor}))
        .await;
    assert_eq!(rest["files"].as_array().unwrap().len(), 5);
    assert_eq!(rest["next_cursor"], Value::Null);
}

#[tokio::test]
async fn write_and_delete_cannot_reach_uploads_by_any_spelling() {
    let e = env();
    upload(&e, b"bytes", "image/png");
    let before = e.files.files_of(USER);
    for path in [
        format!("/{PATH}"),
        format!("../../{PATH}"),
        format!("..%2F..%2F{PATH}"),
        format!("%2e%2e/%2e%2e/{PATH}"),
    ] {
        let write = e.call("write", json!({"path": path, "content": "x"})).await;
        assert_eq!(write, json!({"error": PATH_OUTSIDE}), "write {path}");
        let delete = e.call("delete", json!({"path": path})).await;
        assert_eq!(delete, json!({"error": PATH_OUTSIDE}), "delete {path}");
    }
    assert_eq!(e.files.files_of(USER), before);
    // A folder of that name inside the agent's own folder is just a folder.
    let own = e.call("write", json!({"path": PATH, "content": "x"})).await;
    assert_eq!(own["path"], PATH);
    let rows = e.files.files_of(USER);
    assert_eq!(rows.iter().filter(|f| f.path == PATH).count(), 1);
    assert_eq!(rows.iter().find(|f| f.path == PATH), before.first());
}

#[tokio::test]
async fn a_pdf_is_returned_as_exact_bytes_by_content_type_or_by_magic() {
    let e = env();
    let declared = b"%PDF\0\xff";
    let pin = attached(&e, declared, "application/pdf; charset=binary");
    let got = e.call("view", args(&pin)).await;
    assert_eq!(decoded_field(&got, "pdf_base64"), declared);
    assert_eq!(got["media_type"], "application/pdf");
    assert_eq!(got["path"], format!("/{PATH}"));
    assert_eq!(got["version"], 1);
    assert_eq!(got["sha256"], json!(pin.sha256));
    assert_eq!(got["size_bytes"], 6);
    assert!(got.get("text").is_none() && got.get("data_base64").is_none());

    let e = env();
    let sniffed = b"%PDF-1.7 \0\xff body";
    let pin = attached(&e, sniffed, "application/octet-stream");
    let got = e.call("view", args(&pin)).await;
    assert_eq!(decoded_field(&got, "pdf_base64"), sniffed);
}

#[tokio::test]
async fn a_pdf_at_the_cap_is_returned_and_a_declared_pdf_over_it_is_a_clear_error() {
    let e = env();
    let at_cap = vec![b'%'; MAX_PDF_BYTES];
    let pin = attached(&e, &at_cap, "application/pdf");
    let got = e.call("view", args(&pin)).await;
    assert_eq!(decoded_field(&got, "pdf_base64").len(), MAX_PDF_BYTES);

    let e = env();
    let over = vec![b'%'; MAX_PDF_BYTES + 1];
    let pin = attached(&e, &over, "application/pdf");
    let got = e.call("view", args(&pin)).await;
    assert_eq!(got, json!({"error": "pdf_too_large"}));

    // Not declared a PDF and over the cap: not text, as before.
    let e = env();
    let pin = attached(&e, &over, "application/octet-stream");
    let got = e.call("view", args(&pin)).await;
    assert_eq!(got, json!({"error": "not_text"}));
}

#[tokio::test]
async fn a_pdf_keeps_every_access_check_of_a_view() {
    let e = env();
    let pdf = b"%PDF-1.7 body";
    let pin = upload(&e, pdf, "application/pdf");
    assert_eq!(e.call("view", args(&pin)).await, json!({"error": REFUSED}));
    e.files.attach(USER, AGENT, TASK, pin.clone());
    e.files.set_sha256(USER, PATH, &sha_of(b"new"));
    assert_eq!(e.call("view", args(&pin)).await, json!({"error": REFUSED}));
    e.files.set_sha256(USER, PATH, &pin.sha256);
    e.objects.insert("up", b"%PDF-evil", "application/pdf");
    assert_eq!(e.call("view", args(&pin)).await, json!({"error": REFUSED}));
}

#[tokio::test]
async fn an_image_type_with_pdf_bytes_stays_on_the_image_path() {
    let e = env();
    let bytes = b"%PDF-1.7 body";
    let pin = attached(&e, bytes, "image/png");
    let got = e.call("view", args(&pin)).await;
    assert_eq!(decoded(&got), bytes);
    assert_eq!(got["media_type"], "image/png");
    assert!(got.get("pdf_base64").is_none());
}

#[tokio::test]
async fn a_plain_text_type_with_pdf_bytes_stays_on_the_text_path() {
    let body = "%PDF-1.7 body";
    for content_type in ["text/plain", " Text/PLAIN ; charset=utf-8"] {
        let e = env();
        let pin = attached(&e, body.as_bytes(), content_type);
        let own = format!("agents/{AGENT}/note.txt");
        e.files
            .insert(USER, &own, "up", i64::try_from(body.len()).unwrap());
        e.files.set_content_type(USER, &own, content_type);
        let viewed = e.call("view", args(&pin)).await;
        let read = e.call("read", json!({"path": "note.txt"})).await;
        for got in [viewed, read] {
            assert_eq!(got["text"], body, "{content_type}: {got}");
            assert!(got.get("pdf_base64").is_none());
        }
    }
}
