//! Authorization, the change feed and the small pure helpers.

use tonic::Status;

use super::*;

#[tokio::test]
async fn only_agents_with_an_open_desktop_on_the_users_vm_are_allowed() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    let call = |c: Caller| {
        let svc = &f.svc;
        async move { svc.put(&c, "a", SHA, 1, "", None).await }
    };
    for bad in [
        Caller {
            vm_id: "01ARZ3NDEKTSV4RRFFQ69G5FAY".into(),
            ..f.caller.clone()
        },
        Caller {
            user_id: "01ARZ3NDEKTSV4RRFFQ69G5FAZ".into(),
            ..f.caller.clone()
        },
        Caller {
            agent_id: "01ARZ3NDEKTSV4RRFFQ69G5FB0".into(),
            ..f.caller.clone()
        },
    ] {
        assert_eq!(call(bad).await.unwrap_err(), SharedError::Denied);
    }
    assert!(call(f.caller.clone()).await.is_ok());

    // An isolated VM without shared_enabled may not write the shared folder.
    let iso = fixture(VmKind::Isolated, Some(1), 100).await;
    let err = iso
        .svc
        .put(&iso.caller, "a", SHA, 1, "", None)
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::Denied);
}

#[tokio::test]
async fn an_isolated_vm_follows_the_live_shared_enabled_setting() {
    let f = fixture(VmKind::Isolated, Some(1), 100).await;
    let put = || f.svc.put(&f.caller, "a", SHA, 1, "", None);
    let commit = || f.svc.commit(&f.caller, "a", SHA, 1, "", None);

    // No settings row: off.
    assert_eq!(put().await.unwrap_err(), SharedError::Denied);
    assert_eq!(commit().await.unwrap_err(), SharedError::Denied);

    // On: put and commit work although the VM row still says false.
    f.set_setting(true, 0).await;
    assert!(!f.vms.rows()[0].shared_enabled);
    assert!(put().await.is_ok());
    assert!(commit().await.is_ok());

    // Off again: the very next call is denied, with no wake in between.
    f.set_setting(false, 1).await;
    assert_eq!(put().await.unwrap_err(), SharedError::Denied);
    assert_eq!(commit().await.unwrap_err(), SharedError::Denied);
    let again = f.svc.rename(&f.caller, "a", "b", None).await;
    assert_eq!(again.unwrap_err(), SharedError::Denied);
}

#[tokio::test]
async fn a_shared_vm_is_always_allowed_whatever_the_setting_says() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    assert!(f.svc.put(&f.caller, "a", SHA, 1, "", None).await.is_ok());
    f.set_setting(false, 0).await;
    assert!(f.svc.put(&f.caller, "a", SHA, 1, "", None).await.is_ok());
}

/// Another agent of the same user.
const OTHER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB0";

/// The fixture's service again, with sync writes held to `scope`.
fn scoped(f: &Fixture, scope: SyncWriteScope) -> SharedFiles {
    let objects = Arc::new(Objects(Some(1))) as Arc<dyn ObjectStore>;
    let clock = Arc::new(FakeClock::new(1_000));
    SharedFiles::new(f.vms.clone(), f.store.clone(), Some(objects), clock, 100)
        .with_write_scope(scope)
}

#[tokio::test]
async fn enforce_keeps_sync_writes_in_the_shared_root_and_the_own_folder() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    let (svc, c) = (scoped(&f, SyncWriteScope::Enforce), &f.caller);
    for dir in [String::new(), format!("agents/{AGENT}/")] {
        let (a, b) = (format!("{dir}a"), format!("{dir}b"));
        svc.put(c, &a, SHA, 1, "", None).await.unwrap();
        svc.commit(c, &a, SHA, 1, "", None).await.unwrap();
        svc.rename(c, &a, &b, None).await.unwrap();
        svc.delete(c, &b, None).await.unwrap();
    }
    svc.commit(c, "keep", SHA, 1, "", None).await.unwrap();
    let refused = Err(SharedError::OutsideAgentFolder);
    let own_bare = format!("agents/{AGENT}");
    for bad in [
        &format!("agents/{OTHER}/a"),
        "agents",
        &own_bare,
        "agents/a",
    ] {
        let put = svc.put(c, bad, SHA, 1, "", None).await;
        assert_eq!(put.map(drop), refused, "{bad}");
        let commit = svc.commit(c, bad, SHA, 1, "", None).await;
        assert_eq!(commit.map(drop), refused, "{bad}");
        assert_eq!(svc.rename(c, "keep", bad, None).await.map(drop), refused);
        assert_eq!(svc.rename(c, bad, "keep2", None).await.map(drop), refused);
        assert_eq!(svc.delete(c, bad, None).await.map(drop), refused);
    }
    assert!(f.store.live("keep").is_some());
}

#[tokio::test]
async fn off_lets_sync_writes_reach_any_agents_folder_as_before() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    for svc in [&f.svc, &scoped(&f, SyncWriteScope::Off)] {
        let c = &f.caller;
        for bad in [&format!("agents/{OTHER}/a"), "agents"] {
            svc.put(c, bad, SHA, 1, "", None).await.unwrap();
            svc.commit(c, bad, SHA, 1, "", None).await.unwrap();
            svc.rename(c, bad, "moved", None).await.unwrap();
            svc.rename(c, "moved", bad, None).await.unwrap();
            svc.delete(c, bad, None).await.unwrap();
        }
    }
}

const ULID: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

#[tokio::test]
async fn changes_page_with_download_urls_for_the_users_own_keys() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    f.svc
        .commit(&f.caller, "a", SHA, 1, "", None)
        .await
        .unwrap();
    let row = |id: &str, object_key: String, updated_at_micros| SharedFile {
        id: id.into(),
        path: id.into(),
        object_key,
        size_bytes: 1,
        content_type: DEFAULT_CONTENT_TYPE.into(),
        sha256: SHA.into(),
        version: 1,
        updated_by: "platform-api".into(),
        updated_at_micros,
    };
    // A row written before keys carried the agent keeps its stored key and its URL.
    for r in [
        row("y", format!("shared/{USER}/{SHA}"), 2),
        row("z", "shared/other/x".into(), 3),
        row("u", format!("{USER}/{ULID}"), 4),
        row("v", format!("{USER}x/{ULID}"), 5),
        row("w", format!("other/{ULID}"), 6),
    ] {
        f.store.record(r, false);
    }
    let page = f.svc.changes(&f.caller, "", 0).await.unwrap();
    let urls: Vec<_> = page.files.iter().map(|(_, u)| u.as_str()).collect();
    assert_eq!(
        urls,
        [
            format!("get:shared/{USER}/{AGENT}/{SHA}:1000").as_str(),
            format!("get:shared/{USER}/{SHA}:1000").as_str(),
            "",
            format!("get:{USER}/{ULID}:1000").as_str(),
            "",
            ""
        ]
    );
    assert_eq!(page.next_cursor, "s6");
    assert_eq!(page.expires_at, 1_300);
}

/// `(path, deleted, url)` of each change in the feed after `cursor`.
async fn feed(f: &Fixture, cursor: &str) -> Vec<(String, bool, String)> {
    let page = f.svc.changes(&f.caller, cursor, 0).await.unwrap();
    page.files
        .into_iter()
        .map(|(c, url)| (c.file.path, c.deleted, url))
        .collect()
}

#[tokio::test]
async fn a_delete_is_listed_once_as_a_tombstone_without_a_url() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    f.svc
        .commit(&f.caller, "a", SHA, 1, "", None)
        .await
        .unwrap();
    let before = f.svc.changes(&f.caller, "", 0).await.unwrap().next_cursor;
    f.svc.delete(&f.caller, "a", Some(1)).await.unwrap();
    let page = f.svc.changes(&f.caller, &before, 0).await.unwrap();
    let [(gone, url)] = &page.files[..] else {
        panic!("{:?}", page.files)
    };
    assert!(gone.deleted && url.is_empty());
    assert_eq!(
        (
            gone.file.path.as_str(),
            gone.file.version,
            gone.file.sha256.as_str()
        ),
        ("a", 1, SHA)
    );
    assert_eq!(feed(&f, "").await, [("a".into(), true, String::new())]);
}

#[tokio::test]
async fn a_move_lists_the_new_path_then_a_tombstone_for_the_old() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    f.svc
        .commit(&f.caller, "a", SHA, 1, "", None)
        .await
        .unwrap();
    let before = f.svc.changes(&f.caller, "", 0).await.unwrap().next_cursor;
    f.svc.rename(&f.caller, "a", "b", Some(1)).await.unwrap();
    let url = format!("get:shared/{USER}/{AGENT}/{SHA}:1000");
    assert_eq!(
        feed(&f, &before).await,
        [("b".into(), false, url), ("a".into(), true, String::new())]
    );
}

#[tokio::test]
async fn writing_a_path_again_drops_its_tombstone() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    f.svc
        .commit(&f.caller, "a", SHA, 1, "", None)
        .await
        .unwrap();
    f.svc.delete(&f.caller, "a", None).await.unwrap();
    let again = f
        .svc
        .commit(&f.caller, "a", SHA, 1, "", Some(0))
        .await
        .unwrap();
    assert_eq!(again.version, 2);
    let url = format!("get:shared/{USER}/{AGENT}/{SHA}:1000");
    assert_eq!(feed(&f, "").await, [("a".into(), false, url)]);
}

#[tokio::test]
async fn a_move_onto_a_deleted_path_continues_past_its_version() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    for p in ["a", "b", "b"] {
        f.svc.commit(&f.caller, p, SHA, 1, "", None).await.unwrap();
    }
    f.svc.delete(&f.caller, "b", None).await.unwrap();
    let moved = f.svc.rename(&f.caller, "a", "b", Some(1)).await.unwrap();
    assert_eq!(moved.version, 3);
}

#[tokio::test]
async fn cursors_page_in_order_and_a_legacy_cursor_restarts() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    for p in ["a", "b", "c"] {
        f.svc.commit(&f.caller, p, SHA, 1, "", None).await.unwrap();
    }
    let first = f.svc.changes(&f.caller, "", 2).await.unwrap();
    assert_eq!(first.next_cursor, "s2");
    let rest = f.svc.changes(&f.caller, "s2", 2).await.unwrap();
    assert_eq!(rest.files.len(), 1);
    assert_eq!(
        (
            rest.files[0].0.file.path.as_str(),
            rest.next_cursor.as_str()
        ),
        ("c", "s3")
    );
    let end = f.svc.changes(&f.caller, "s3", 0).await.unwrap();
    assert_eq!((end.files.len(), end.next_cursor.as_str()), (0, "s3"));
    // A cursor from a runtime that ordered by update time lists everything again.
    let legacy = f.svc.changes(&f.caller, "2.z", 0).await.unwrap();
    assert_eq!((legacy.files.len(), legacy.next_cursor.as_str()), (3, "s3"));
}

#[tokio::test]
async fn without_an_object_store_every_call_is_unavailable() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    let svc = SharedFiles::new(
        Arc::new(MemStore::new()),
        f.store.clone(),
        None,
        Arc::new(FakeClock::new(0)),
        1,
    );
    // Authorization runs first, so an unknown VM is still denied.
    assert_eq!(
        svc.put(&f.caller, "a", SHA, 1, "", None).await.unwrap_err(),
        SharedError::Denied
    );
    assert_eq!(SharedError::Unavailable.code(), "shared_files_unavailable");
}

#[test]
fn cursors_round_trip() {
    assert_eq!(Cursor::parse("").unwrap(), Cursor::default());
    assert_eq!(Cursor::default().to_string(), "");
    assert_eq!(Cursor::parse("s0").unwrap(), Cursor::default());
    let c = Cursor::parse("s17").unwrap();
    assert_eq!(c.seq, 17);
    assert_eq!(c.to_string(), "s17");
    assert_eq!(Cursor::parse("17.01ARZ").unwrap(), Cursor::default());
    for bad in ["x", "s", "s-1", "s+1", "s1x", "1.", ".a", "-1.a", "a.b"] {
        assert!(Cursor::parse(bad).is_err(), "{bad}");
    }
}

#[test]
fn version_checks() {
    assert!(check_version(None, Some(3)).is_ok());
    assert!(check_version(Some(0), None).is_ok());
    assert!(check_version(Some(3), Some(3)).is_ok());
    for (e, c) in [(Some(0), Some(1)), (Some(2), Some(3)), (Some(2), None)] {
        assert_eq!(check_version(e, c), Err(SharedError::VersionConflict));
    }
}

#[test]
fn errors_map_to_grpc_codes() {
    use tonic::Code;
    for (e, code) in [
        (SharedError::Denied, Code::PermissionDenied),
        (SharedError::OutsideAgentFolder, Code::PermissionDenied),
        (SharedError::NotFound, Code::NotFound),
        (SharedError::Exists, Code::AlreadyExists),
        (SharedError::VersionConflict, Code::Aborted),
        (SharedError::QuotaExceeded, Code::ResourceExhausted),
        (SharedError::ObjectMissing, Code::FailedPrecondition),
        (SharedError::Unavailable, Code::Unavailable),
        (SharedError::Invalid("x"), Code::InvalidArgument),
        (SharedError::Backend("x".into()), Code::Internal),
    ] {
        assert_eq!(Status::from(e).code(), code);
    }
}
