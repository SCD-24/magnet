use super::*;

const ROOM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB9";

#[tokio::test]
async fn move_renames_within_own_folder_and_member_room() {
    let e = env();
    e.files.rooms().join(USER, AGENT, ROOM);
    e.call("write", json!({"path": "tmp/draft.md", "content": "hello"}))
        .await;

    let moved = e
        .call(
            "move",
            json!({"from": "tmp/draft.md", "to": "decisions/final.md", "expected_version": 1}),
        )
        .await;
    assert_eq!(moved["from"], "tmp/draft.md");
    assert_eq!(moved["to"], "decisions/final.md");
    assert_eq!(moved["version"], 2);
    assert_eq!(moved["size_bytes"], 5);

    let read_old = e.call("read", json!({"path": "tmp/draft.md"})).await;
    assert_eq!(read_old["error"], "not_found");
    let read_new = e.call("read", json!({"path": "decisions/final.md"})).await;
    assert_eq!(read_new["text"], "hello");

    let to_room = e
        .call(
            "move",
            json!({"from": "decisions/final.md", "to": format!("/rooms/{ROOM}/decisions/final.md")}),
        )
        .await;
    assert_eq!(to_room["to"], format!("/rooms/{ROOM}/decisions/final.md"));
}

#[tokio::test]
async fn move_refuses_overwrite_wrong_version_and_out_of_scope() {
    let e = env();
    e.call("write", json!({"path": "a.md", "content": "a"}))
        .await;
    e.call("write", json!({"path": "b.md", "content": "b"}))
        .await;

    let exists = e.call("move", json!({"from": "a.md", "to": "b.md"})).await;
    assert_eq!(exists["error"], "already_exists");

    let stale = e
        .call(
            "move",
            json!({"from": "a.md", "to": "c.md", "expected_version": 9}),
        )
        .await;
    assert_eq!(stale["error"], "version_conflict");

    let outside = e
        .call("move", json!({"from": "a.md", "to": "/shared/c.md"}))
        .await;
    assert_eq!(outside["error"], PATH_OUTSIDE);
    assert!(
        outside["message"]
            .as_str()
            .unwrap_or_default()
            .contains("omit the leading /shared prefix"),
        "{outside}"
    );

    let home = e
        .call("move", json!({"from": "~/a.md", "to": "c.md"}))
        .await;
    assert_eq!(home["error"], "invalid_home_call");
}

#[tokio::test]
async fn delete_folder_clears_subfolder_only_and_refuses_roots() {
    let e = env();
    e.files.rooms().join(USER, AGENT, ROOM);
    e.call("write", json!({"path": "tmp/pr-1/a.md", "content": "a"}))
        .await;
    e.call(
        "write",
        json!({"path": "tmp/pr-1/sub/b.md", "content": "b"}),
    )
    .await;
    e.call("write", json!({"path": "tmp/pr-2/c.md", "content": "c"}))
        .await;
    e.call(
        "write",
        json!({"path": format!("/rooms/{ROOM}/tmp/x/1.md"), "content": "1"}),
    )
    .await;
    e.call(
        "write",
        json!({"path": format!("/rooms/{ROOM}/decisions/keep.md"), "content": "k"}),
    )
    .await;

    let res = e.call("delete_folder", json!({"path": "tmp/pr-1"})).await;
    assert_eq!(res["path"], "tmp/pr-1/");
    assert_eq!(res["deleted_count"], 2);
    assert_eq!(res["has_more"], false);

    assert_eq!(
        e.call("read", json!({"path": "tmp/pr-1/a.md"})).await["error"],
        "not_found"
    );
    assert_eq!(
        e.call("read", json!({"path": "tmp/pr-2/c.md"})).await["text"],
        "c"
    );

    let room_res = e
        .call(
            "delete_folder",
            json!({"path": format!("/rooms/{ROOM}/tmp/x/")}),
        )
        .await;
    assert_eq!(room_res["path"], format!("/rooms/{ROOM}/tmp/x/"));
    assert_eq!(room_res["deleted_count"], 1);
    assert_eq!(
        e.call(
            "read",
            json!({"path": format!("/rooms/{ROOM}/decisions/keep.md")})
        )
        .await["text"],
        "k"
    );

    for refused in [
        String::new(),
        "/".to_string(),
        format!("/agents/{AGENT}"),
        format!("/agents/{AGENT}/"),
        format!("/rooms/{ROOM}"),
        format!("/rooms/{ROOM}/"),
        "/shared/tmp".to_string(),
    ] {
        let out = e.call("delete_folder", json!({"path": refused})).await;
        assert_eq!(out["error"], PATH_OUTSIDE, "path={refused:?} out={out}");
    }
}

#[tokio::test]
async fn read_missing_with_shared_prefix_returns_hint() {
    let e = env();
    let res = e
        .call("read", json!({"path": "/shared/rooms/abc/note.md"}))
        .await;
    assert_eq!(res["error"], "not_found");
    assert!(
        res["hint"]
            .as_str()
            .unwrap_or_default()
            .contains("omit the leading /shared prefix"),
        "{res}"
    );
}
