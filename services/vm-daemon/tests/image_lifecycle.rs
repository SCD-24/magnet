//! Real-container tests of desktop restart and request validation on the agent VM image (#191).
//! VM roles and skipping are documented in `image.rs`.

#![allow(clippy::too_many_lines, clippy::result_large_err)]

mod image_common;

use guard_proto::computer::v1::VmKind as PbKind;
use guard_proto::vmdaemon::v1::StopDesktopRequest;
use image_common::*;
use tonic::Code;

/// First display of this target's range (see [`image_common::next_display`]).
const DISPLAY_BASE: i32 = 400;

#[tokio::test]
async fn stop_and_restart_keep_the_user_home_and_chromium_profile() {
    let Some(vm) = vm(Role::Shared) else { return };
    let id = new_agent();
    let (user, display) = (user_of(&id), next_display());
    let home = format!("/home/{user}");
    let profile = format!("{home}/.config/chromium-profile");
    let info = ensure_on(&vm, &id, false, display).await;
    let uid = exec(&vm, &["id", "-u", &user]).must("id -u");
    let first_invocation = invocation(&vm, &id);

    // Chromium writes its profile on first start; wait for it, then add our own markers.
    let local_state = format!("{profile}/Local State");
    wait_until("Chromium to write its profile", || {
        exec(&vm, &["test", "-s", &local_state]).ok()
    });
    in_unit(
        &vm,
        &id,
        &format!("mkdir -p '{profile}/Default' && echo cookie > '{profile}/Default/marker' && echo notes > '{home}/notes.txt'"),
    )
    .must("write marker files");

    stop(&vm, &id).await;
    stop(&vm, &id).await; // stopping a stopped desktop is fine
    assert!(
        !is_active(&vm, &id),
        "the unit is still active after StopDesktop"
    );
    assert!(
        !sh(&vm, &format!("test -e '{}'", info.vnc_socket)).ok(),
        "vnc.sock remains"
    );
    assert_eq!(
        exec(&vm, &["id", "-u", &user]).must("id -u"),
        uid,
        "the user is kept"
    );
    assert_eq!(
        exec(&vm, &["cat", &format!("{profile}/Default/marker")]).must("cat marker"),
        "cookie"
    );
    assert_eq!(
        exec(&vm, &["cat", &format!("{home}/notes.txt")]).must("cat notes"),
        "notes"
    );

    let again = ensure_on(&vm, &id, false, display).await;
    assert_eq!(again.user, user);
    assert!(is_active(&vm, &id));
    assert_ne!(invocation(&vm, &id), first_invocation, "a new unit run");
    assert_eq!(
        exec(&vm, &["id", "-u", &user]).must("id -u"),
        uid,
        "same uid after restart"
    );
    assert_eq!(
        in_unit(&vm, &id, &format!("cat '{profile}/Default/marker'")).must("marker in the unit"),
        "cookie"
    );
    assert_eq!(
        exec(&vm, &["stat", "-c", "%a %U", &profile]).must("stat profile"),
        format!("700 {user}")
    );
    assert_eq!(
        exec(&vm, &["stat", "-c", "%a %U", &home]).must("stat home"),
        format!("700 {user}")
    );
    // The profile Chromium wrote before the stop is the one it reopens.
    assert!(
        exec(&vm, &["test", "-s", &local_state]).ok(),
        "Chromium's Local State vanished"
    );
}

#[tokio::test]
async fn invalid_ids_displays_kinds_and_callers_are_refused_and_create_no_user() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let users_before = agent_users(&vm);

    // Non-ULID agent ids and out-of-range displays are InvalidArgument.
    let ok_id = new_agent();
    for bad in [
        "",
        "root",
        "../etc/passwd",
        "$(id)",
        "01ARZ3NDEKTSV4RRFFQ69G5FA;",
        "91ARZ3NDEKTSV4RRFFQ69G5FAW",
        "01ARZ3NDEKTSV4RRFFQ69G5FAWX",
        "01ARZ3NDEKTSV4RRFFQ69G5FA",
        "01arz3ndektsv4rrffq69g5faw",
        "01ARZ3NDEKTSV4RRFFQ69G5FAU",
    ] {
        let err = try_ensure(&vm, Who::Runtime, bad, PbKind::Isolated as i32, false, 5)
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::InvalidArgument, "agent id {bad:?}: {err}");
        let mut c = client(&vm, Who::Runtime).await.unwrap();
        let stop = c
            .stop_desktop(StopDesktopRequest {
                agent_id: bad.to_string(),
            })
            .await
            .unwrap_err();
        assert_eq!(stop.code(), Code::InvalidArgument, "StopDesktop {bad:?}");
    }
    for display in [0, -1, 10_000, i32::MAX, i32::MIN] {
        let err = try_ensure(
            &vm,
            Who::Runtime,
            &ok_id,
            PbKind::Isolated as i32,
            false,
            display,
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.code(),
            Code::InvalidArgument,
            "display {display}: {err}"
        );
    }
    for kind in [0, 3, 99, -1] {
        let err = try_ensure(&vm, Who::Runtime, &ok_id, kind, false, 5)
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::InvalidArgument, "kind {kind}: {err}");
    }

    // A valid request from another workload, or with a certificate from an untrusted CA, is
    // refused before anything is provisioned.
    let other = new_agent();
    let err = try_ensure(
        &vm,
        Who::OtherWorkload,
        &other,
        PbKind::Isolated as i32,
        false,
        5,
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied, "{err}");
    let rogue = new_agent();
    let err = try_ensure(
        &vm,
        Who::UntrustedCa,
        &rogue,
        PbKind::Isolated as i32,
        false,
        5,
    )
    .await
    .expect_err("a certificate from an untrusted CA must not be accepted");
    assert!(
        !matches!(err.code(), Code::InvalidArgument | Code::Ok),
        "the untrusted client got past TLS: {err}"
    );

    for id in [&ok_id, &other, &rogue] {
        let user = user_of(id);
        assert!(!exec(&vm, &["id", "-u", &user]).ok(), "{user} was created");
        assert!(!sh(
            &vm,
            &format!("test -e /home/{user} || test -e /run/magnet/{user}")
        )
        .ok());
        assert!(!is_active(&vm, id));
    }
    // No malformed user appeared, whatever the other tests are creating concurrently.
    let valid_user = |u: &str| {
        u.strip_prefix("agent-").is_some_and(|rest| {
            rest.len() == 26
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
        })
    };
    let users_after = agent_users(&vm);
    assert!(
        users_after.iter().all(|u| valid_user(u)),
        "malformed agent users: {users_after:?} (before: {users_before:?})"
    );
}
