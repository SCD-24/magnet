//! Real-container tests of desktop restart and request validation on the agent VM image (#191).
//! VM roles and skipping are documented in `image.rs`.

#![allow(clippy::too_many_lines, clippy::result_large_err)]

mod image_common;

use guard_proto::computer::v1::VmKind as PbKind;
use guard_proto::vmdaemon::v1::StopDesktopRequest;
use image_common::*;
use tokio::sync::Mutex;
use tonic::Code;

/// First display of this target's range (see [`image_common::next_display`]).
const DISPLAY_BASE: i32 = 400;

/// The tests on the FLIP VM take turns: one deletes users and restarts the daemon.
static FLIP_VM: Mutex<()> = Mutex::const_new(());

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

/// A uid that has no passwd entry; it is inside the agent range, but nothing relies on that.
const OLD_UID: u32 = 31_337;

#[tokio::test]
async fn a_home_with_old_owners_is_repaired_without_touching_symlink_targets() {
    let Some(vm) = vm(Role::Shared) else { return };
    let (a, b) = (new_agent(), new_agent());
    let (user_a, user_b) = (user_of(&a), user_of(&b));
    let (home_a, home_b) = (format!("/home/{user_a}"), format!("/home/{user_b}"));
    let etc_target = format!("/etc/home-repair-target-{user_a}");
    ensure(&vm, &b, false).await;
    sh(
        &vm,
        &format!("echo b-secret > '{home_b}/secret' && chown {user_b}:{user_b} '{home_b}/secret' && echo x > '{etc_target}'"),
    )
    .must("plant the targets");

    // A home as an earlier uid left it: owned by OLD_UID, with a nested 0600 file and symlinks
    // to files of another agent and of /etc.
    sh(
        &vm,
        &format!(
            "mkdir -p '{home_a}/.config/chromium-profile' '{home_a}/work' && \
             echo old_owner_file > '{home_a}/.config/chromium-profile/old-owner-file' && \
             chmod 0600 '{home_a}/.config/chromium-profile/old-owner-file' && \
             ln -s '{home_b}/secret' '{home_a}/link-agent' && ln -s '{etc_target}' '{home_a}/link-etc' && \
             chown -hR {OLD_UID}:{OLD_UID} '{home_a}'"
        ),
    )
    .must("plant the old home");
    let owners =
        |paths: &[&str]| sh(&vm, &format!("stat -c %u:%g {}", paths.join(" "))).must("stat");
    let targets = [home_b.as_str().to_string() + "/secret", etc_target.clone()];
    let before = owners(&[&targets[0], &targets[1]]);

    ensure(&vm, &a, false).await;

    let leftovers = sh(
        &vm,
        &format!("find '{home_a}' -xdev \\( ! -user {user_a} -o ! -group {user_a} \\) -print"),
    )
    .must("find leftovers owners");
    assert_eq!(leftovers, "", "files still owned by another uid");
    let old_owner_file = format!("{home_a}/.config/chromium-profile/old-owner-file");
    assert_eq!(
        exec(&vm, &["stat", "-c", "%U:%G %a", &old_owner_file]).must("stat old-owner-file"),
        format!("{user_a}:{user_a} 600")
    );
    let links = [format!("{home_a}/link-agent"), format!("{home_a}/link-etc")];
    for link in &links {
        let owner = exec(&vm, &["stat", "-c", "%U", link]).must("stat link");
        assert_eq!(owner, user_a, "the link itself is the agent's: {link}");
    }
    let after = owners(&[&targets[0], &targets[1]]);
    assert_eq!(after, before, "a symlink target changed owner");

    // The repair opened nothing to the other agent: its unit still cannot read this home.
    let read = in_unit(&vm, &b, &format!("cat '{old_owner_file}'"));
    assert!(!read.ok(), "another agent read the home: {}", read.text());
    sh(&vm, &format!("rm -f '{etc_target}'")).must("remove the /etc target");
}

/// Prints the two lowest agent-range uids that are in neither `passwd`, the uid map nor owning
/// (as user or group) anything under `/home`: what the daemon would hand out next.
const NEXT_FREE_UIDS: &str = "{ getent passwd | cut -d: -f3; cut -d' ' -f2 /home/.magnet-agent-uids; \
     find /home -xdev -printf '%U\\n%G\\n'; } | \
     awk -v min=20000 '{ used[$1] = 1 } END { for (i = min; n < 2; i++) if (!used[i]) { print i; n++ } }'";

#[tokio::test]
async fn a_new_agent_skips_uids_that_own_files_under_home_but_not_symlink_targets() {
    let Some(vm) = vm(Role::Flip) else { return };
    let _turn = FLIP_VM.lock().await;
    let (a, b) = (new_agent(), new_agent());
    let (user_a, user_b) = (user_of(&a), user_of(&b));
    let (home_b, target) = (
        format!("/home/{user_b}"),
        format!("/etc/uid-guard-{user_a}"),
    );
    ensure(&vm, &b, false).await;
    let free = sh(&vm, NEXT_FREE_UIDS).must("the next free uids");
    let ids: Vec<u32> = free.lines().map(|l| l.parse().unwrap()).collect();
    let (owned, linked) = (ids[0], ids[1]);

    // `owned` is the uid the next agent would get, and now owns a file deep in another home;
    // `linked` owns only the target of a symlink in that home.
    sh(
        &vm,
        &format!(
            "mkdir -p '{home_b}/deep/er/still' && echo old > '{home_b}/deep/er/still/file' && \
             chown -h {owned}:{owned} '{home_b}/deep/er/still/file' && \
             echo x > '{target}' && chown {linked}:{linked} '{target}' && ln -s '{target}' '{home_b}/link'"
        ),
    )
    .must("plant the owners");
    ensure(&vm, &a, false).await;

    let uid_a = sh(&vm, &format!("id -u {user_a}")).must("id -u");
    sh(
        &vm,
        &format!("rm -rf '{home_b}/deep' '{home_b}/link' '{target}'"),
    )
    .must("clean up");
    assert_ne!(
        uid_a,
        owned.to_string(),
        "the new agent got a uid that owns files"
    );
    assert_eq!(
        uid_a,
        linked.to_string(),
        "a symlink target's owner was treated as taken"
    );
}

/// Removes the agent's user and group from `passwd` and `group` and keeps its home.
fn delete_account_keep_home(vm: &Vm, user: &str) {
    sh(
        vm,
        &format!(
            "userdel '{user}' && {{ ! getent group '{user}' >/dev/null || groupdel '{user}'; }}"
        ),
    )
    .must("delete the account");
    assert!(!exec(vm, &["id", "-u", user]).ok(), "{user} still exists");
}

/// Simulates a VM reset; it is NOT a VM reset (no Firecracker, no fresh rootfs). A reset gives the
/// VM a new rootfs, so `passwd` and `group` lose the agents, while `/home` and the uid map in it
/// stay on the workspace disk. Here the real `userdel` removes the accounts without their homes
/// and the real daemon restarts. The agents start in the other order; each must get its old uid
/// from the map, because first-come allocation would swap them and leave homes with a stranger.
#[tokio::test]
async fn agents_keep_their_uids_when_accounts_vanish_and_start_in_another_order() {
    let Some(vm) = vm(Role::Flip) else { return };
    let _turn = FLIP_VM.lock().await;
    let (a, b) = (new_agent(), new_agent());
    let agents = [(&a, user_of(&a)), (&b, user_of(&b))];
    let mut old_uids = Vec::new();
    for (id, user) in &agents {
        ensure(&vm, id, false).await;
        old_uids.push(exec(&vm, &["id", "-u", user]).must("id -u"));
        in_unit(&vm, id, &format!("echo secret > '/home/{user}/private'")).must("write a file");
    }

    for (id, user) in &agents {
        stop(&vm, id).await;
        delete_account_keep_home(&vm, user);
    }
    sh(&vm, "systemctl restart vm-daemon").must("restart the daemon");
    wait_until("the daemon to be healthy", || {
        sh(&vm, "curl -fsS http://127.0.0.1:4230/healthz").ok()
    });

    for (id, _) in agents.iter().rev() {
        ensure(&vm, id, false).await;
    }
    for ((id, user), old_uid) in agents.iter().zip(&old_uids) {
        let home = format!("/home/{user}");
        let uid = exec(&vm, &["id", "-u", user]).must("id -u");
        assert_eq!(&uid, old_uid, "{user} got another uid after the reset");
        let strays = sh(&vm, &format!("find '{home}' -xdev ! -user {user} -print"));
        assert_eq!(strays.must("find"), "", "files of {user} lost their owner");
        let read = in_unit(&vm, id, &format!("cat '{home}/private'"));
        assert_eq!(read.must("read the file in the unit"), "secret");
    }
}
