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
async fn reads_are_capped_at_8000_characters() {
    let e = env();
    e.call(
        "write",
        json!({"path": "big.txt", "content": "a".repeat(9000)}),
    )
    .await;
    let read = e
        .call("read", json!({"path": "big.txt", "max_chars": 50_000}))
        .await;
    assert_eq!(read["text"].as_str().unwrap().len(), 8000);
    assert_eq!(read["next_offset"], 8000);
    assert_eq!(read["total_chars"], 9000);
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
