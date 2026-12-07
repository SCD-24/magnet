use super::*;

#[tokio::test]
async fn paths_outside_the_agent_folder_are_expected_failures() {
    let e = env();
    let bad = [
        "../x",
        "a/../../b",
        "%2e%2e/x",
        "%252e%252e/x",
        "a/%2E%2e/b",
        "a\0b",
        "a\\b",
        "..",
        ".",
        "a/./b",
        "../01ARZ3NDEKTSV4RRFFQ69G5FAX/secret.txt",
        "a/../../../etc",
    ];
    for tool in ["read", "write", "delete"] {
        for p in bad {
            let args = if tool == "write" {
                json!({"path": p, "content": "x"})
            } else {
                json!({"path": p})
            };
            let got = e.call(tool, args).await;
            assert_eq!(got["error"], PATH_OUTSIDE, "{tool} {p:?}");
        }
        let args = if tool == "write" {
            json!({"path": "/../x", "content": "x"})
        } else {
            json!({"path": "/../x"})
        };
        assert_eq!(
            e.call(tool, args).await["error"],
            PATH_OUTSIDE,
            "{tool} /../x"
        );
    }
    assert_eq!(e.files.files_of(USER).len(), 0);
    assert!(e.objects.is_empty());
}

#[tokio::test]
async fn a_sibling_agents_files_are_unreachable() {
    let e = env();
    e.objects.insert("k", b"secret", "text/plain");
    e.files
        .insert(USER, &format!("agents/{OTHER_AGENT}/secret.txt"), "k", 6);
    let read = e
        .call(
            "read",
            json!({"path": format!("../{OTHER_AGENT}/secret.txt")}),
        )
        .await;
    assert_eq!(read["error"], PATH_OUTSIDE);
    let read = e
        .call(
            "read",
            json!({"path": format!("agents/{OTHER_AGENT}/secret.txt")}),
        )
        .await;
    assert_eq!(read["error"], "not_found");
    let del = e
        .call(
            "delete",
            json!({"path": format!("../{OTHER_AGENT}/secret.txt")}),
        )
        .await;
    assert_eq!(del["error"], PATH_OUTSIDE);
    assert_eq!(e.files.files_of(USER).len(), 1);
}

#[tokio::test]
async fn a_write_over_256_kib_is_too_large() {
    let e = env();
    let ok = e
        .call(
            "write",
            json!({"path": "a.txt", "content": "a".repeat(MAX_WRITE_BYTES)}),
        )
        .await;
    assert_eq!(ok["size_bytes"], 262_144);
    let big = e
        .call(
            "write",
            json!({"path": "b.txt", "content": "a".repeat(MAX_WRITE_BYTES + 1)}),
        )
        .await;
    assert_eq!(big["error"], "too_large");
    assert_eq!(e.files.files_of(USER).len(), 1);
    assert_eq!(e.objects.len(), 1);
}

#[tokio::test]
async fn the_write_that_crosses_the_agent_quota_stores_nothing() {
    let e = env_with(1000);
    e.call(
        "write",
        json!({"path": "a.txt", "content": "a".repeat(600)}),
    )
    .await;
    let over = e
        .call(
            "write",
            json!({"path": "b.txt", "content": "b".repeat(401)}),
        )
        .await;
    assert_eq!(over["error"], "quota_exceeded");
    assert_eq!(e.files.files_of(USER).len(), 1);
    assert_eq!(e.objects.len(), 1, "the new object is removed again");
    // Replacing a file counts only the difference; exactly at the quota passes.
    let fit = e
        .call(
            "write",
            json!({"path": "b.txt", "content": "b".repeat(400)}),
        )
        .await;
    assert_eq!(fit["version"], 1);
    let swap = e
        .call(
            "write",
            json!({"path": "a.txt", "content": "c".repeat(600)}),
        )
        .await;
    assert_eq!(swap["version"], 2);
    // Another writer's files outside the folder do not count against the agent.
    e.files.insert(USER, "elsewhere.bin", "k", 5000);
    let still = e
        .call(
            "write",
            json!({"path": "a.txt", "content": "d".repeat(600)}),
        )
        .await;
    assert_eq!(still["version"], 3);
}

#[tokio::test]
async fn the_user_quota_applies_across_the_whole_shared_folder() {
    let actions = Arc::new(MemActions::new());
    let files = Arc::new(MemFiles::new());
    let objects = Arc::new(MemObjects::new());
    files.insert(USER, "big.bin", "k", 990);
    let control = control();
    let svc = FileActions::new(
        actions.clone(),
        files.clone(),
        Some(objects),
        control.clone(),
        Arc::new(FakeClock::new(T0)),
        Arc::new(MemSettings::default()),
        FileLimits {
            agent_quota: i64::MAX,
            user_quota: 1000,
        },
    );
    let e = Env {
        svc,
        actions,
        files,
        objects: Arc::new(MemObjects::new()),
        control,
        settings: Arc::new(MemSettings::default()),
        n: Mutex::new(0),
    };
    let over = e
        .call("write", json!({"path": "a.txt", "content": "a".repeat(11)}))
        .await;
    assert_eq!(over["error"], "quota_exceeded");
    let fit = e
        .call("write", json!({"path": "a.txt", "content": "a".repeat(10)}))
        .await;
    assert_eq!(fit["version"], 1);
}

#[tokio::test]
async fn a_stale_expected_version_is_a_version_conflict() {
    let e = env();
    let stale = e
        .call(
            "write",
            json!({"path": "a.txt", "content": "x", "expected_version": 3}),
        )
        .await;
    assert_eq!(stale["error"], "version_conflict");
    let create = e
        .call(
            "write",
            json!({"path": "a.txt", "content": "x", "expected_version": 0}),
        )
        .await;
    assert_eq!(create["version"], 1);
    let again = e
        .call(
            "write",
            json!({"path": "a.txt", "content": "y", "expected_version": 0}),
        )
        .await;
    assert_eq!(again["error"], "version_conflict");
    let del = e
        .call("delete", json!({"path": "a.txt", "expected_version": 7}))
        .await;
    assert_eq!(del["error"], "version_conflict");
    assert_eq!(e.files.files_of(USER).len(), 1);
    assert_eq!(e.objects.len(), 1);
}

#[tokio::test]
async fn a_deleted_path_written_again_continues_past_its_version() {
    let e = env();
    e.call("write", json!({"path": "a.txt", "content": "x"}))
        .await;
    e.call("delete", json!({"path": "a.txt"})).await;
    let again = e
        .call("write", json!({"path": "a.txt", "content": "y"}))
        .await;
    assert_eq!(again["version"], 2);
}

/// #1430 step 2: the files tool releases the key an overwrite or a delete drops. The in-memory
/// store mirrors `PgStore`, whose `tests/files_pg` case checks the real release rows.
#[tokio::test]
async fn an_overwrite_and_a_delete_release_the_dropped_object_key() {
    let e = env();
    let key_of = |e: &Env| e.files.files_of(USER)[0].object_key.clone();
    e.call("write", json!({"path": "a.txt", "content": "x"}))
        .await;
    let first = key_of(&e);
    assert!(
        e.files.released_keys(USER).is_empty(),
        "a create drops nothing"
    );
    e.call("write", json!({"path": "a.txt", "content": "y"}))
        .await;
    let second = key_of(&e);
    assert_ne!(first, second);
    assert_eq!(e.files.released_keys(USER), vec![first.clone()]);
    let refused = e
        .call("delete", json!({"path": "a.txt", "expected_version": 7}))
        .await;
    assert_eq!(refused["error"], "version_conflict");
    assert_eq!(
        e.files.released_keys(USER).len(),
        1,
        "a refused delete releases nothing"
    );
    e.call("delete", json!({"path": "a.txt"})).await;
    assert_eq!(e.files.released_keys(USER), vec![first, second]);
    assert_eq!(e.files.released_keys("other-user"), Vec::<String>::new());
}

#[tokio::test]
async fn a_room_write_is_bounded_by_the_shared_quota() {
    let actions = Arc::new(MemActions::new());
    let files = Arc::new(MemFiles::new());
    let objects = Arc::new(MemObjects::new());
    files.insert(USER, "big.bin", "k", 990);
    files.rooms().join(USER, AGENT, super::access::ROOM);
    let path = format!("/rooms/{}/a.txt", super::access::ROOM);
    let control = control();
    let svc = FileActions::new(
        actions.clone(),
        files.clone(),
        Some(objects.clone()),
        control.clone(),
        Arc::new(FakeClock::new(T0)),
        Arc::new(MemSettings::default()),
        FileLimits {
            agent_quota: 5,
            user_quota: 1000,
        },
    );
    let e = Env {
        svc,
        actions,
        files,
        objects,
        control,
        settings: Arc::new(MemSettings::default()),
        n: Mutex::new(0),
    };
    let over = e
        .call("write", json!({"path": path, "content": "a".repeat(11)}))
        .await;
    assert_eq!(over["error"], "quota_exceeded");
    // Over the agent quota but within the shared quota: the shared quota is the bound.
    let fit = e
        .call("write", json!({"path": path, "content": "a".repeat(10)}))
        .await;
    assert_eq!(fit["version"], 1, "{fit}");
    assert_eq!(fit["path"], path);
    assert!(e
        .files
        .files_of(USER)
        .iter()
        .any(|f| path.ends_with(&f.path)));
}

#[tokio::test]
async fn the_own_folder_through_the_shared_root_keeps_the_agent_quota() {
    // B9: "/agents/<own>/x" is the relative path "x", so the agent quota bounds it.
    let actions = Arc::new(MemActions::new());
    let files = Arc::new(MemFiles::new());
    let objects = Arc::new(MemObjects::new());
    let control = control();
    let svc = FileActions::new(
        actions.clone(),
        files.clone(),
        Some(objects.clone()),
        control.clone(),
        Arc::new(FakeClock::new(T0)),
        Arc::new(MemSettings::default()),
        FileLimits {
            agent_quota: 5,
            user_quota: 1000,
        },
    );
    let e = Env {
        svc,
        actions,
        files,
        objects,
        control,
        settings: Arc::new(MemSettings::default()),
        n: Mutex::new(0),
    };
    let own = format!("/agents/{AGENT}/x.txt");
    let over = e
        .call("write", json!({"path": own, "content": "abcdef"}))
        .await;
    assert_eq!(over["error"], "quota_exceeded", "{over}");
    let fit = e
        .call("write", json!({"path": own, "content": "abcde"}))
        .await;
    assert_eq!(fit["version"], 1, "{fit}");
    assert_eq!(fit["path"], "x.txt");
}
