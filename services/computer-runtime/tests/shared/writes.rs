use super::*;

#[tokio::test]
async fn commit_replace_move_and_delete_keep_versions_and_audit_every_change() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let svc = service(&e, 10, 1_000);
    let actor = format!("agent:{}", c.agent_id);

    let up = svc
        .put(&c, "docs/a.txt", &sha(1), 10, "text/plain", Some(0))
        .await
        .unwrap();
    let key = format!("shared/{}/{}/{}", c.user_id, c.agent_id, sha(1));
    assert_eq!(up.object_key, key);
    assert_eq!(up.url, format!("put:{key}:{}:10", sha(1)));
    assert_eq!(svc.changes(&c, "", 0).await.unwrap().files.len(), 0);

    let f = svc
        .commit(&c, "docs/a.txt", &sha(1), 10, "text/plain", Some(0))
        .await
        .unwrap();
    assert_eq!((f.version, f.updated_by.as_str()), (1, actor.as_str()));
    assert_eq!(f.object_key, key);
    let err = svc
        .commit(&c, "docs/a.txt", &sha(2), 10, "", Some(0))
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::VersionConflict);
    let f = svc
        .commit(&c, "docs/a.txt", &sha(2), 10, "", Some(1))
        .await
        .unwrap();
    assert_eq!((f.version, f.sha256.as_str()), (2, sha(2).as_str()));
    assert_eq!(f.content_type, "application/octet-stream");

    let err = svc
        .rename(&c, "docs/a.txt", "docs/b.txt", Some(1))
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::VersionConflict);
    let err = svc
        .rename(&c, "nope", "docs/b.txt", None)
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::NotFound);
    svc.commit(&c, "docs/b.txt", &sha(3), 10, "", None)
        .await
        .unwrap();
    let err = svc
        .rename(&c, "docs/a.txt", "docs/b.txt", None)
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::Exists);
    let moved = svc
        .rename(&c, "docs/a.txt", "docs/c.txt", Some(2))
        .await
        .unwrap();
    assert_eq!((moved.path.as_str(), moved.version), ("docs/c.txt", 3));

    let err = svc.delete(&c, "docs/c.txt", Some(2)).await.unwrap_err();
    assert_eq!(err, SharedError::VersionConflict);
    let gone = svc.delete(&c, "docs/c.txt", Some(3)).await.unwrap();
    assert_eq!(gone.sha256, sha(2));
    assert_eq!(
        svc.delete(&c, "docs/c.txt", None).await.unwrap_err(),
        SharedError::NotFound
    );

    let ev = |t: &str| {
        (
            t.to_string(),
            "untrusted".to_string(),
            actor.clone(),
            Some(c.agent_id.clone()),
        )
    };
    assert_eq!(
        events(&e.admin, &c.user_id).await,
        vec![
            ev("shared_file.deleted"),
            ev("shared_file.moved"),
            ev("shared_file.written"),
            ev("shared_file.written"),
            ev("shared_file.written"),
        ]
    );
    // Rejected calls left no event behind; the feed shows the survivor, then the moved-away
    // and the deleted path as tombstones.
    assert_eq!(
        feed(&svc, &c, "").await,
        [
            ("docs/b.txt", false),
            ("docs/a.txt", true),
            ("docs/c.txt", true)
        ]
        .map(|(p, d)| (p.into(), d))
    );
}

#[tokio::test]
async fn quota_holds_under_concurrent_commits() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let svc = Arc::new(service(&e, 40, 100));
    let calls: Vec<_> = (0..6u8)
        .map(|n| {
            let (svc, c) = (svc.clone(), c.clone());
            tokio::spawn(async move {
                svc.commit(&c, &format!("f{n}"), &sha(n), 40, "", None)
                    .await
            })
        })
        .collect();
    let mut ok = 0;
    for call in calls {
        match call.await.unwrap() {
            Ok(_) => ok += 1,
            Err(err) => assert_eq!(err, SharedError::QuotaExceeded),
        }
    }
    assert_eq!(ok, 2);
    let mut tx = scoped(&e.admin, "computer_service", &c.user_id).await;
    let used: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM computer.shared_file \
         WHERE user_id = $1::text",
    )
    .bind(&c.user_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(used, 80);
    let err = svc.put(&c, "g", &sha(9), 40, "", None).await.unwrap_err();
    assert_eq!(err, SharedError::QuotaExceeded);
    svc.put(&c, "f0", &sha(9), 100, "", None).await.unwrap_err();
}

#[tokio::test]
async fn only_agents_with_a_desktop_on_a_shared_vm_may_write() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let svc = service(&e, 1, 1_000);

    // Another user's VM id, a VM of this user without the agent's desktop, an isolated VM.
    let stranger = caller(&e).await;
    let wrong_vm = Caller {
        vm_id: stranger.vm_id.clone(),
        ..c.clone()
    };
    assert_eq!(
        svc.put(&wrong_vm, "a", &sha(1), 1, "", None)
            .await
            .unwrap_err(),
        SharedError::Denied
    );
    let (_, other_agent) = seed(&e.admin).await;
    let wrong_agent = Caller {
        agent_id: other_agent,
        ..c.clone()
    };
    assert_eq!(
        svc.put(&wrong_agent, "a", &sha(1), 1, "", None)
            .await
            .unwrap_err(),
        SharedError::Denied
    );

    let iso = e
        .lifecycle
        .ensure_running(&isolated(&c.user_id, &c.agent_id))
        .await
        .unwrap();
    e.lifecycle
        .ensure_desktop(&isolated(&c.user_id, &c.agent_id), &c.agent_id)
        .await
        .unwrap();
    let from_iso = Caller {
        vm_id: iso.id,
        ..c.clone()
    };
    assert_eq!(
        svc.put(&from_iso, "a", &sha(1), 1, "", None)
            .await
            .unwrap_err(),
        SharedError::Denied
    );
    assert!(svc.put(&c, "a", &sha(1), 1, "", None).await.is_ok());
}

/// Creates room `room` of `c`'s user, archived when `archived`, with `c`'s agent as a member.
async fn room_with_agent(e: &Env, c: &Caller, room: &str, archived: bool) {
    let mut tx = e.admin.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(&c.user_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO runtime.room (id, user_id, title, archived_at) VALUES ($1::text, $2::text, \
         'r', CASE WHEN $3 THEN now() END)",
    )
    .bind(room)
    .bind(&c.user_id)
    .bind(archived)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO runtime.room_member (room_id, user_id, agent_id) \
         VALUES ($1::text, $2::text, $3::text)",
    )
    .bind(room)
    .bind(&c.user_id)
    .bind(&c.agent_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn enforce_holds_sync_writes_to_the_own_folder_and_member_rooms_and_off_keeps_any() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let (room, archived) = (ulid(), ulid());
    room_with_agent(&e, &c, &room, false).await;
    room_with_agent(&e, &c, &archived, true).await;
    let enforce = service(&e, 1, 1_000).with_write_scope(SyncWriteScope::Enforce);
    let (own, in_room) = (format!("agents/{}/", c.agent_id), format!("rooms/{room}/"));
    for dir in [own.as_str(), in_room.as_str()] {
        let (a, b) = (format!("{dir}a"), format!("{dir}b"));
        enforce.put(&c, &a, &sha(1), 1, "", None).await.unwrap();
        enforce.commit(&c, &a, &sha(1), 1, "", None).await.unwrap();
        enforce.rename(&c, &a, &b, None).await.unwrap();
        enforce.delete(&c, &b, None).await.unwrap();
    }
    let keep = format!("{own}keep");
    enforce
        .commit(&c, &keep, &sha(1), 1, "", None)
        .await
        .unwrap();
    let other = format!("agents/{}/a", ulid());
    let (stranger, gone) = (format!("rooms/{}/a", ulid()), format!("rooms/{archived}/a"));
    let refused = Err(SharedError::OutsideAgentFolder);
    for bad in ["a", "agents", "rooms", &other, &stranger, &gone] {
        let put = enforce.put(&c, bad, &sha(1), 1, "", None).await;
        assert_eq!(put.map(drop), refused, "{bad}");
        let commit = enforce.commit(&c, bad, &sha(1), 1, "", None).await;
        assert_eq!(commit.map(drop), refused, "{bad}");
        let to = enforce.rename(&c, &keep, bad, None).await;
        assert_eq!(to.map(drop), refused, "{bad}");
        let from = enforce.rename(&c, bad, &keep, None).await;
        assert_eq!(from.map(drop), refused, "{bad}");
        assert_eq!(enforce.delete(&c, bad, None).await.map(drop), refused);
    }

    // Off (an operator setting) still takes the root and the other agent's folder.
    let off = service(&e, 1, 1_000).with_write_scope(SyncWriteScope::Off);
    off.put(&c, &other, &sha(2), 1, "", None).await.unwrap();
    off.commit(&c, &other, &sha(2), 1, "", None).await.unwrap();
    off.rename(&c, &other, "moved", None).await.unwrap();
    off.rename(&c, "moved", &other, None).await.unwrap();
    off.delete(&c, &other, None).await.unwrap();
}

#[tokio::test]
async fn a_path_written_again_after_a_delete_or_move_never_reuses_a_version() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let svc = service(&e, 1, 1_000);
    let push = |path: &'static str, n: u8, expected: i32| {
        let (svc, c) = (&svc, &c);
        async move { svc.commit(c, path, &sha(n), 1, "", Some(expected)).await }
    };

    // The VM knows data.csv at version 1; the user deletes it and uploads a new one.
    push("data.csv", 1, 0).await.unwrap();
    svc.delete(&c, "data.csv", Some(1)).await.unwrap();
    assert_eq!(push("data.csv", 2, 0).await.unwrap().version, 2);
    // The VM's stale push, delete and move are refused instead of replacing the new file.
    assert_eq!(
        push("data.csv", 3, 1).await.unwrap_err(),
        SharedError::VersionConflict
    );
    assert_eq!(
        svc.delete(&c, "data.csv", Some(1)).await.unwrap_err(),
        SharedError::VersionConflict
    );
    assert_eq!(
        svc.rename(&c, "data.csv", "x.csv", Some(1))
            .await
            .unwrap_err(),
        SharedError::VersionConflict
    );

    // A file moved onto a deleted path continues that path's versions.
    svc.delete(&c, "data.csv", Some(2)).await.unwrap();
    push("new.csv", 4, 0).await.unwrap();
    let moved = svc
        .rename(&c, "new.csv", "data.csv", Some(1))
        .await
        .unwrap();
    assert_eq!((moved.path.as_str(), moved.version), ("data.csv", 3));
    assert_eq!(
        push("data.csv", 5, 2).await.unwrap_err(),
        SharedError::VersionConflict
    );
}

/// Object keys `user` released so far, sorted (read as `platform_api_files`, which may also
/// write them).
pub(super) async fn released(e: &Env, user: &str) -> Vec<String> {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    let keys: Vec<String> = sqlx::query_scalar(
        "SELECT object_key FROM computer.shared_object_release \
         WHERE user_id = $1::text ORDER BY object_key",
    )
    .bind(user)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    keys
}

#[tokio::test]
async fn an_overwrite_commit_and_a_delete_record_a_release_in_their_own_transaction() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let svc = service(&e, 10, 1_000);
    let key = |n: u8| format!("shared/{}/{}/{}", c.user_id, c.agent_id, sha(n));

    svc.commit(&c, "a.txt", &sha(1), 10, "", Some(0))
        .await
        .unwrap();
    assert!(
        released(&e, &c.user_id).await.is_empty(),
        "a create drops nothing"
    );
    svc.commit(&c, "a.txt", &sha(1), 10, "", None)
        .await
        .unwrap();
    assert!(
        released(&e, &c.user_id).await.is_empty(),
        "the same bytes again keep the same key"
    );
    // A refused overwrite rolls its release back with the rest.
    svc.commit(&c, "a.txt", &sha(2), 10, "", Some(1))
        .await
        .unwrap_err();
    assert_eq!(released(&e, &c.user_id).await, Vec::<String>::new());
    svc.commit(&c, "a.txt", &sha(2), 10, "", Some(2))
        .await
        .unwrap();
    assert_eq!(released(&e, &c.user_id).await, vec![key(1)]);
    svc.delete(&c, "a.txt", None).await.unwrap();
    let mut both = vec![key(1), key(2)];
    both.sort();
    assert_eq!(released(&e, &c.user_id).await, both);
}
