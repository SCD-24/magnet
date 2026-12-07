use base64::Engine;

use super::*;

#[tokio::test]
async fn write_then_read_round_trips_with_a_correct_window() {
    let e = env();
    let wrote = e
        .call(
            "write",
            json!({"path": "notes/a.md", "content": "héllo wörld"}),
        )
        .await;
    assert_eq!(
        wrote,
        json!({"path": "notes/a.md", "version": 1, "size_bytes": 13})
    );
    let stored = e.files.files_of(USER);
    assert_eq!(stored[0].path, format!("agents/{AGENT}/notes/a.md"));
    assert_eq!(stored[0].content_type, "text/markdown");
    assert_eq!(stored[0].updated_by, format!("agent:{AGENT}"));
    let read = e.call("read", json!({"path": "notes/a.md"})).await;
    assert_eq!(read["text"], "héllo wörld");
    assert_eq!(read["version"], 1);
    assert_eq!(read["total_chars"], 11);
    assert_eq!(read["next_offset"], Value::Null);
    let part = e
        .call(
            "read",
            json!({"path": "notes/a.md", "offset": 1, "max_chars": 4}),
        )
        .await;
    assert_eq!(part["text"], "éllo");
    assert_eq!(part["offset"], 1);
    assert_eq!(part["next_offset"], 5);
    let tail = e
        .call(
            "read",
            json!({"path": "notes/a.md", "offset": 5, "max_chars": 100}),
        )
        .await;
    assert_eq!(tail["text"], " wörld");
    assert_eq!(tail["next_offset"], Value::Null);
    let beyond = e
        .call("read", json!({"path": "notes/a.md", "offset": 99}))
        .await;
    assert_eq!(beyond["text"], "");
    assert_eq!(beyond["offset"], 11);
    let again = e
        .call(
            "write",
            json!({"path": "notes/a.md", "content": "v2", "expected_version": 1}),
        )
        .await;
    assert_eq!(again["version"], 2);
    assert_eq!(e.objects.len(), 1, "the superseded object is removed");
    let txt = e
        .call("write", json!({"path": "b.txt", "content": "x"}))
        .await;
    assert_eq!(txt["version"], 1);
    assert_eq!(e.files.files_of(USER)[0].content_type, "text/plain");
}

#[tokio::test]
async fn reads_are_capped_at_a_24000_character_result() {
    let e = env();
    e.call(
        "write",
        json!({"path": "big.txt", "content": "a".repeat(25_000)}),
    )
    .await;
    let read = e
        .call("read", json!({"path": "big.txt", "max_chars": 50_000}))
        .await;
    assert_eq!(read["text"].as_str().unwrap().len(), 23_866);
    assert_eq!(read["next_offset"], 23_866);
    assert_eq!(read["total_chars"], 25_000);
}

#[tokio::test]
async fn list_shows_only_the_agents_own_folder() {
    let e = env();
    e.call("write", json!({"path": "a.txt", "content": "1"}))
        .await;
    e.call("write", json!({"path": "dir/b.txt", "content": "22"}))
        .await;
    e.files
        .insert(USER, &format!("agents/{OTHER_AGENT}/secret.txt"), "k1", 5);
    e.files.insert(USER, "mine.txt", "k2", 5);
    e.files
        .insert(USER, &format!("agents/{AGENT}x/near.txt"), "k3", 5);
    let all = e.call("list", json!({})).await;
    let paths: Vec<&str> = all["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, ["a.txt", "dir/b.txt"]);
    assert_eq!(all["files"][1]["size_bytes"], 2);
    assert_eq!(all["files"][1]["updated_at"], "1970-01-01T00:00:02Z");
    assert_eq!(all["next_cursor"], Value::Null);
    let dir = e.call("list", json!({"prefix": "dir/"})).await;
    assert_eq!(dir["files"].as_array().unwrap().len(), 1);
    let sibling = e
        .call("list", json!({"prefix": format!("../{OTHER_AGENT}/")}))
        .await;
    assert_eq!(sibling["error"], PATH_OUTSIDE);
}

#[tokio::test]
async fn list_pages_by_cursor() {
    let e = env();
    for i in 0..(LIST_PAGE + 2) {
        e.files.insert(
            USER,
            &format!("agents/{AGENT}/f{i:03}.txt"),
            &format!("k{i}"),
            1,
        );
    }
    let first = e.call("list", json!({})).await;
    assert_eq!(first["files"].as_array().unwrap().len(), LIST_PAGE);
    let cursor = first["next_cursor"].as_str().unwrap().to_string();
    assert_eq!(cursor, "f099.txt");
    let second = e.call("list", json!({"cursor": cursor})).await;
    assert_eq!(second["files"].as_array().unwrap().len(), 2);
    assert_eq!(second["next_cursor"], Value::Null);
}

#[tokio::test]
async fn delete_removes_the_row_and_the_object() {
    let e = env();
    e.call("write", json!({"path": "a.txt", "content": "bye"}))
        .await;
    assert_eq!(e.objects.len(), 1);
    let gone = e.call("delete", json!({"path": "a.txt"})).await;
    assert_eq!(gone, json!({"path": "a.txt", "deleted": true}));
    assert_eq!(e.files.files_of(USER).len(), 0);
    assert!(e.objects.is_empty());
    let again = e.call("delete", json!({"path": "a.txt"})).await;
    assert_eq!(again["error"], "not_found");
    let missing = e.call("read", json!({"path": "a.txt"})).await;
    assert_eq!(missing["error"], "not_found");
}

#[tokio::test]
async fn an_object_shared_with_another_file_survives_a_delete() {
    let e = env();
    e.objects.insert("shared/x", b"same", "text/plain");
    e.files
        .insert(USER, &format!("agents/{AGENT}/a.txt"), "shared/x", 4);
    e.files.insert(USER, "other.txt", "shared/x", 4);
    e.call("delete", json!({"path": "a.txt"})).await;
    assert_eq!(e.objects.len(), 1);
}

#[tokio::test]
async fn binary_objects_are_not_text() {
    let e = env();
    e.objects
        .insert("png", &[0x89, b'P', b'N', b'G', 0xff, 0x00], "image/png");
    e.files
        .insert(USER, &format!("agents/{AGENT}/a.png"), "png", 6);
    let got = e.call("read", json!({"path": "a.png"})).await;
    assert_eq!(got["error"], "not_text");
    // Valid UTF-8 with a NUL and an image type is still not text; plain text with an
    // unspecific content type is.
    e.objects.insert("nul", b"a\0b", "application/octet-stream");
    e.files
        .insert(USER, &format!("agents/{AGENT}/nul.bin"), "nul", 3);
    e.files.set_content_type(
        USER,
        &format!("agents/{AGENT}/nul.bin"),
        "application/octet-stream",
    );
    assert_eq!(
        e.call("read", json!({"path": "nul.bin"})).await["error"],
        "not_text"
    );
    e.objects
        .insert("txt", b"plain", "application/octet-stream");
    e.files
        .insert(USER, &format!("agents/{AGENT}/up.txt"), "txt", 5);
    e.files.set_content_type(
        USER,
        &format!("agents/{AGENT}/up.txt"),
        "application/octet-stream",
    );
    assert_eq!(
        e.call("read", json!({"path": "up.txt"})).await["text"],
        "plain"
    );
    // Larger than the fetch limit.
    e.objects
        .insert("huge", &vec![b'x'; MAX_FETCH_BYTES + 1], "text/plain");
    e.files.insert(
        USER,
        &format!("agents/{AGENT}/huge.txt"),
        "huge",
        i64::try_from(MAX_FETCH_BYTES).unwrap() + 1,
    );
    assert_eq!(
        e.call("read", json!({"path": "huge.txt"})).await["error"],
        "not_text"
    );
}

/// Stores a root file and one in another agent's folder, plus this agent's own `a.txt`.
fn seed_shared(e: &Env) {
    e.files.insert(USER, "test-upload.txt", "k0", 5);
    e.files
        .insert(USER, &format!("agents/{OTHER_AGENT}/x.txt"), "k1", 5);
    e.files
        .insert(USER, &format!("agents/{AGENT}/a.txt"), "k2", 5);
}

fn paths_of(v: &Value) -> Vec<String> {
    v["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn slash_paths_read_from_the_shared_root() {
    let e = env();
    e.objects.insert("k0", b"root text", "text/plain");
    e.files.insert(USER, "test-upload.txt", "k0", 9);
    let read = e.call("read", json!({"path": "/test-upload.txt"})).await;
    assert_eq!(read["text"], "root text");
    assert_eq!(read["path"], "/test-upload.txt");
    let own = e.call("read", json!({"path": "test-upload.txt"})).await;
    assert_eq!(
        own["error"], "not_found",
        "relative paths stay in the agent folder"
    );
}

#[tokio::test]
async fn slash_list_shows_the_whole_shared_folder_with_slash_paths() {
    let e = env();
    seed_shared(&e);
    let all = e.call("list", json!({"prefix": "/"})).await;
    assert_eq!(
        paths_of(&all),
        [
            format!("/agents/{AGENT}/a.txt"),
            format!("/agents/{OTHER_AGENT}/x.txt"),
            "/test-upload.txt".to_string()
        ]
    );
    let other = e
        .call("list", json!({"prefix": format!("/agents/{OTHER_AGENT}/")}))
        .await;
    assert_eq!(paths_of(&other), [format!("/agents/{OTHER_AGENT}/x.txt")]);
    let rel = e.call("list", json!({})).await;
    assert_eq!(paths_of(&rel), ["a.txt"], "relative lists are unchanged");
}

#[tokio::test]
async fn slash_list_pages_by_cursor() {
    let e = env();
    for i in 0..(LIST_PAGE + 2) {
        e.files
            .insert(USER, &format!("f{i:03}.txt"), &format!("k{i}"), 1);
    }
    let first = e.call("list", json!({"prefix": "/"})).await;
    assert_eq!(paths_of(&first).len(), LIST_PAGE);
    let cursor = first["next_cursor"].as_str().unwrap().to_string();
    assert_eq!(cursor, "/f099.txt");
    let second = e
        .call("list", json!({"prefix": "/", "cursor": cursor}))
        .await;
    assert_eq!(paths_of(&second), ["/f100.txt", "/f101.txt"]);
    assert_eq!(second["next_cursor"], Value::Null);
}

#[tokio::test]
async fn malformed_slash_paths_stay_outside() {
    let e = env();
    for bad in [
        "//x",
        "/../x",
        "/a/../b",
        "/./x",
        "/a\\b",
        "/%2e%2e/x",
        "/%2fx",
        "/a%00b",
    ] {
        let read = e.call("read", json!({"path": bad})).await;
        assert_eq!(read["error"], PATH_OUTSIDE, "read {bad}");
        let list = e.call("list", json!({"prefix": bad})).await;
        assert_eq!(list["error"], PATH_OUTSIDE, "list {bad}");
        let cursor = e.call("list", json!({"prefix": "/", "cursor": bad})).await;
        assert_eq!(cursor["error"], PATH_OUTSIDE, "cursor {bad}");
    }
}

#[tokio::test]
async fn a_slash_write_lands_in_a_member_room_and_a_slash_delete_removes_it() {
    let e = env();
    e.files.rooms().join(USER, AGENT, super::access::ROOM);
    let path = format!("/rooms/{}/x.txt", super::access::ROOM);
    let w = e
        .call("write", json!({"path": path, "content": "yes"}))
        .await;
    assert_eq!(w["path"], path);
    let rows = e.files.files_of(USER);
    assert_eq!(rows.len(), 1);
    assert_eq!(format!("/{}", rows[0].path), path);
    let d = e.call("delete", json!({"path": path})).await;
    assert_eq!(d["deleted"], true);
    assert_eq!(e.files.files_of(USER).len(), 0);
}

#[tokio::test]
async fn write_and_delete_refuse_the_root_and_another_agents_folder() {
    let e = env();
    for bad in [
        "/x.txt",
        "/agents/someone-else/x.txt",
        "/../x",
        "/uploads/x",
    ] {
        let w = e.call("write", json!({"path": bad, "content": "no"})).await;
        assert_eq!(w["error"], PATH_OUTSIDE, "write {bad}");
        let d = e.call("delete", json!({"path": bad})).await;
        assert_eq!(d["error"], PATH_OUTSIDE, "delete {bad}");
    }
    assert_eq!(e.files.files_of(USER).len(), 0);
}

/// Stores `bytes` as the agent's own `name` with `content_type`.
fn seed_file(e: &Env, name: &str, bytes: &[u8], content_type: &str) {
    let path = format!("agents/{AGENT}/{name}");
    e.objects.insert(name, bytes, content_type);
    e.files
        .insert(USER, &path, name, i64::try_from(bytes.len()).unwrap());
    e.files.set_content_type(USER, &path, content_type);
}

fn pdf_bytes_of(v: &Value) -> Vec<u8> {
    let data = v["pdf_base64"].as_str().unwrap();
    base64::engine::general_purpose::STANDARD
        .decode(data)
        .unwrap()
}

#[tokio::test]
async fn a_pdf_is_returned_as_exact_bytes_by_content_type_or_by_magic() {
    let e = env();
    let declared = [b'%', b'P', b'D', b'F', 0, 255, 1];
    seed_file(&e, "a.pdf", &declared, "Application/PDF; q=1");
    let got = e.call("read", json!({"path": "a.pdf"})).await;
    assert_eq!(pdf_bytes_of(&got), declared);
    assert_eq!(got["media_type"], "application/pdf");
    assert_eq!(got["path"], "a.pdf");
    assert_eq!(got["version"], 1);
    assert_eq!(got["size_bytes"], 7);
    assert!(got.get("text").is_none());

    let sniffed = b"%PDF-1.7 \0\xff body";
    seed_file(&e, "scan.bin", sniffed, "application/octet-stream");
    let got = e.call("read", json!({"path": "scan.bin"})).await;
    assert_eq!(pdf_bytes_of(&got), sniffed);
}

#[tokio::test]
async fn pdf_size_caps_and_unchanged_text_and_image_results() {
    let e = env();
    let size = i64::try_from(MAX_PDF_BYTES).unwrap() + 1;
    for (name, content_type, error) in [
        ("big.pdf", "application/pdf", "pdf_too_large"),
        ("big.txt", "text/plain", "not_text"),
        ("big.bin", "application/octet-stream", "not_text"),
    ] {
        e.files
            .insert(USER, &format!("agents/{AGENT}/{name}"), "none", size);
        e.files
            .set_content_type(USER, &format!("agents/{AGENT}/{name}"), content_type);
        let got = e.call("read", json!({"path": name})).await;
        assert_eq!(got, json!({"error": error}), "{name}");
    }
    // An image type stays an image, whatever its bytes; text keeps its result.
    seed_file(&e, "x.png", b"%PDF-1.7", "image/png");
    let got = e.call("read", json!({"path": "x.png"})).await;
    assert_eq!(got, json!({"error": "not_text"}));
    seed_file(&e, "t.txt", b"text with %PDF- inside", "text/plain");
    let got = e.call("read", json!({"path": "t.txt"})).await;
    assert_eq!(got["text"], "text with %PDF- inside");
}

#[tokio::test]
async fn a_pdf_read_keeps_refusing_uploads_and_paths_outside_the_folder() {
    let e = env();
    let path = "uploads/01ARZ3NDEKTSV4RRFFQ69G5FAV/doc.pdf";
    e.objects.insert("up", b"%PDF-1.7", "application/pdf");
    e.files.insert(USER, path, "up", 8);
    e.files.set_content_type(USER, path, "application/pdf");
    let got = e.call("read", json!({"path": format!("/{path}")})).await;
    assert_eq!(got, json!({"error": PATH_OUTSIDE}));
    let got = e.call("read", json!({"path": "../doc.pdf"})).await;
    assert_eq!(got, json!({"error": PATH_OUTSIDE}));
}
