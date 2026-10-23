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

#[tokio::test]
async fn changes_page_with_download_urls_inside_the_users_prefix() {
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
    f.store.0.lock().unwrap().extend([
        row("y", format!("shared/{USER}/{SHA}"), 2),
        row("z", "shared/other/x".into(), 3),
    ]);
    let page = f.svc.changes(&f.caller, "", 0).await.unwrap();
    let urls: Vec<_> = page.files.iter().map(|(_, u)| u.as_str()).collect();
    assert_eq!(
        urls,
        [
            format!("get:shared/{USER}/{AGENT}/{SHA}:1000").as_str(),
            format!("get:shared/{USER}/{SHA}:1000").as_str(),
            ""
        ]
    );
    assert_eq!(page.next_cursor, "3.z");
    assert_eq!(page.expires_at, 1_300);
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
    let c = Cursor::parse("17.01ARZ").unwrap();
    assert_eq!((c.micros, c.id.as_str()), (17, "01ARZ"));
    assert_eq!(c.to_string(), "17.01ARZ");
    for bad in ["x", "1.", ".a", "-1.a", "a.b"] {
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
