use super::*;
use crate::settings::{Change, SettingsStore};

/// Saves `AGENT`'s computer settings.
async fn configure(e: &Env, isolated: bool, shared_enabled: bool) {
    let change = Change {
        isolated,
        shared_enabled,
        expected_version: 0,
        ..Change::default()
    };
    e.settings.save(USER, AGENT, &change, T0).await.unwrap();
}

fn seed(e: &Env) {
    e.objects.insert("k0", b"root text", "text/plain");
    e.files.insert(USER, "test-upload.txt", "k0", 9);
    e.files
        .insert(USER, &format!("agents/{AGENT}/a.txt"), "k0", 9);
}

#[tokio::test]
async fn isolated_agent_without_shared_access_cannot_use_the_shared_root() {
    let e = env();
    seed(&e);
    configure(&e, true, false).await;
    for (tool, args) in [
        ("read", json!({"path": "/test-upload.txt"})),
        ("list", json!({"prefix": "/"})),
    ] {
        let got = e.call(tool, args).await;
        assert_eq!(got, json!({"error": PATH_OUTSIDE}), "{tool}");
    }
    let own = e.call("read", json!({"path": "a.txt"})).await;
    assert_eq!(own["text"], "root text", "own folder stays readable");
    let listed = e.call("list", json!({})).await;
    assert_eq!(listed["files"][0]["path"], "a.txt");
}

#[tokio::test]
async fn room_writes_and_deletes_follow_the_same_gate() {
    let e = env();
    e.files.rooms().join(USER, AGENT, ROOM);
    configure(&e, true, false).await;
    let path = format!("/rooms/{ROOM}/n.md");
    for (tool, args) in [
        ("write", json!({"path": path, "content": "x"})),
        ("delete", json!({"path": path})),
    ] {
        assert_eq!(e.call(tool, args).await, json!({"error": PATH_OUTSIDE}));
    }
    assert_eq!(e.files.files_of(USER).len(), 0);
    assert!(e.objects.is_empty());

    let e = env();
    e.files.rooms().join(USER, AGENT, ROOM);
    configure(&e, false, false).await;
    let w = e.call("write", json!({"path": path, "content": "x"})).await;
    assert_eq!(
        (w["path"].as_str(), w["version"].as_i64()),
        (Some(path.as_str()), Some(1))
    );
    e.call("write", json!({"path": "n.md", "content": "y"}))
        .await;
    let paths: Vec<String> = e.files.files_of(USER).into_iter().map(|f| f.path).collect();
    assert_eq!(
        paths,
        [format!("agents/{AGENT}/n.md"), format!("rooms/{ROOM}/n.md")]
    );
    let d = e.call("delete", json!({"path": path})).await;
    assert_eq!(d, json!({"path": path, "deleted": true}));
    assert_eq!(e.files.files_of(USER).len(), 1);
}

/// A room `AGENT` is made a member of.
pub(super) const ROOM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB2";

/// Whether `result` is the write scope's refusal, naming the folders an agent may write.
fn scope_refused(result: &Value) -> bool {
    let message = result["message"].as_str().unwrap_or_default();
    result["error"] == PATH_OUTSIDE
        && message.contains(&format!("agents/{AGENT}/"))
        && message.contains("/rooms/<room_id>/")
}

#[tokio::test]
async fn writes_edits_and_deletes_keep_to_the_own_folder_and_member_rooms() {
    let e = env();
    e.files.rooms().join(USER, AGENT, ROOM);
    let strange = "01ARZ3NDEKTSV4RRFFQ69G5FB3";
    for p in [
        format!("agents/{OTHER_AGENT}/x"),
        format!("rooms/{strange}/x"),
        "x".into(),
    ] {
        e.files.insert(USER, &p, "k", 1);
    }
    e.objects.insert("k", b"x", "text/plain");
    let allowed = [
        "a.md".to_string(),
        format!("/agents/{AGENT}/b.md"),
        format!("/rooms/{ROOM}/c.md"),
    ];
    for p in &allowed {
        let w = e.call("write", json!({"path": p, "content": "x"})).await;
        assert_eq!(w["version"], 1, "write {p}: {w}");
        let ed = e
            .call(
                "edit",
                json!({"path": p, "old_string": "x", "new_string": "y"}),
            )
            .await;
        assert_eq!(ed["version"], 2, "edit {p}: {ed}");
        assert_eq!(
            e.call("delete", json!({"path": p})).await["deleted"],
            true,
            "{p}"
        );
    }
    let refused = [
        "/x".to_string(),
        "/notes/x".into(),
        "/agents".into(),
        "/rooms".into(),
        format!("/agents/{OTHER_AGENT}/x"),
        format!("/rooms/{strange}/x"),
        format!("/rooms/{ROOM}"),
        format!("/users/{USER}/x"),
    ];
    for p in &refused {
        let w = e.call("write", json!({"path": p, "content": "y"})).await;
        assert!(scope_refused(&w), "write {p}: {w}");
        let ed = e
            .call(
                "edit",
                json!({"path": p, "old_string": "x", "new_string": "y"}),
            )
            .await;
        assert!(scope_refused(&ed), "edit {p}: {ed}");
        assert!(
            scope_refused(&e.call("delete", json!({"path": p})).await),
            "delete {p}"
        );
    }
    assert!(e.files.files_of(USER).iter().all(|f| f.version == 1));
    assert_eq!(e.files.files_of(USER).len(), 3);
}

#[tokio::test]
async fn a_room_write_follows_the_live_membership_and_fails_closed() {
    let e = env();
    let path = format!("/rooms/{ROOM}/a.md");
    let write = || e.call("write", json!({"path": path, "content": "x"}));
    assert!(scope_refused(&write().await), "not a member");
    e.files.rooms().join(USER, AGENT, ROOM);
    assert_eq!(write().await["version"], 1);
    e.files.rooms().fail(true);
    let req = e.request("write", &json!({"path": path, "content": "x"}));
    let action = action_of(&req.tool_ref, &json!({"path": path, "content": "x"})).unwrap();
    let failed = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(failed.code(), tonic::Code::Internal, "{failed:?}");
    e.files.rooms().fail(false);
    e.files.rooms().leave(USER, AGENT, ROOM);
    assert!(scope_refused(&write().await), "membership revoked");
    e.files.rooms().join(USER, AGENT, ROOM);
    e.files.rooms().archive(USER, ROOM);
    assert!(scope_refused(&write().await), "archived room");
    assert_eq!(e.files.files_of(USER)[0].version, 1);
}

#[tokio::test]
async fn shared_root_is_open_to_shared_vm_and_isolated_with_shared_files() {
    for (isolated, shared_enabled) in [(false, false), (true, true)] {
        let e = env();
        seed(&e);
        configure(&e, isolated, shared_enabled).await;
        let read = e.call("read", json!({"path": "/test-upload.txt"})).await;
        assert_eq!(read["text"], "root text", "{isolated} {shared_enabled}");
        let all = e.call("list", json!({"prefix": "/"})).await;
        assert_eq!(all["files"].as_array().unwrap().len(), 2);
    }
}
