use std::fs::Permissions;
use std::io;
use std::os::unix::fs::PermissionsExt;

use super::*;

/// Mode of a synced directory: the setgid bit is what the VM's `RestrictSUIDSGID` refuses.
const SETGID_MODE: u32 = 0o2770;
/// Why the setgid tests skip in the VM.
pub(super) const SETGID_WHY: &str = "setgid chmod refused (RestrictSUIDSGID sandbox)";

/// True when a setgid chmod in a temp dir is refused with EPERM, as under `RestrictSUIDSGID`.
pub(super) fn setgid_refused() -> bool {
    let dir = tempfile::tempdir().expect("temp dir");
    let chmod = std::fs::set_permissions(dir.path(), Permissions::from_mode(SETGID_MODE));
    setgid_refusal(chmod)
}

/// Reports a test skipped in this environment; the caller returns right after.
pub(super) fn skip(test: &str, why: &str) {
    eprintln!("skipped: {test}: {why}; runs on CI");
}

/// Reads a setgid chmod result: EPERM is the sandbox, success is not, anything else panics.
fn setgid_refusal(chmod: io::Result<()>) -> bool {
    match chmod {
        Ok(()) => false,
        Err(e) if e.raw_os_error() == Some(libc::EPERM) => true,
        Err(e) => panic!("setgid chmod failed for a reason other than EPERM: {e}"),
    }
}

#[test]
fn only_an_eperm_setgid_chmod_counts_as_the_sandbox() {
    assert!(setgid_refusal(Err(io::Error::from_raw_os_error(
        libc::EPERM
    ))));
    assert!(!setgid_refusal(Ok(())));
}

#[test]
#[should_panic(expected = "other than EPERM")]
fn any_other_setgid_chmod_error_is_not_swallowed() {
    setgid_refusal(Err(io::Error::from_raw_os_error(libc::ENOENT)));
}

#[tokio::test]
async fn a_planted_temp_name_symlink_is_never_written_through() {
    let mut env = env();
    let outside = env.dir.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    let target = outside.join("target");
    std::fs::write(&target, "orig").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::os::unix::fs::symlink(&target, env.path(".~sync-1")).unwrap();
    env.fake.server_write("a.txt", "remote", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "orig");
    assert_eq!(std::fs::metadata(&target).unwrap().mode() & 0o777, 0o600);
    assert_eq!(env.read("a.txt"), "remote");
    assert!(std::fs::symlink_metadata(env.path(".~sync-1"))
        .unwrap()
        .file_type()
        .is_symlink());
}

#[tokio::test]
async fn a_symlinked_file_is_not_read_into_a_conflict_copy() {
    let mut env = env();
    env.fake.server_write("report.txt", "v1", AGENT_B);
    env.syncer.pull().await.unwrap();
    let secret = env.dir.path().join("outside/secret");
    std::fs::create_dir_all(secret.parent().unwrap()).unwrap();
    std::fs::write(&secret, "TOPSECRET").unwrap();
    std::fs::remove_file(env.path("report.txt")).unwrap();
    std::os::unix::fs::symlink(&secret, env.path("report.txt")).unwrap();
    env.fake.server_write("report.txt", "v2", AGENT_B);
    env.syncer.pull().await.unwrap();
    for entry in std::fs::read_dir(env.path("")).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        assert!(!name.contains("(conflict"), "conflict copy {name}");
    }
    for p in env.fake.paths() {
        assert!(!p.contains("(conflict"), "uploaded {p}");
        assert_ne!(env.fake.content(&p).as_deref(), Some("TOPSECRET"));
    }
    assert!(std::fs::symlink_metadata(env.path("report.txt"))
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(env.syncer.known("report.txt").unwrap().version, 1);
}

#[tokio::test]
async fn a_symlinked_directory_does_not_redirect_writes() {
    if setgid_refused() {
        skip("a_symlinked_directory_does_not_redirect_writes", SETGID_WHY);
        return;
    }
    let mut env = env();
    env.fake.server_write("docs/x", "v1", AGENT_B);
    env.syncer.pull().await.unwrap();
    let outside = env.dir.path().join("outside/d");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::remove_dir_all(env.path("docs")).unwrap();
    std::os::unix::fs::symlink(&outside, env.path("docs")).unwrap();
    env.fake.server_write("docs/y", "remote", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert!(!outside.join("y").exists());
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
    assert!(env.syncer.known("docs/y").is_none());
    assert_eq!(env.read("ok.txt"), "fine");
}

#[tokio::test]
async fn a_synced_file_replaced_by_a_symlink_is_not_uploaded_through_it() {
    let mut env = env();
    env.write("a.txt", "v1");
    env.settle(written("a.txt"), Some(UID_A)).await;
    let secret = env.dir.path().join("outside/secret");
    std::fs::create_dir_all(secret.parent().unwrap()).unwrap();
    std::fs::write(&secret, "TOPSECRET").unwrap();
    std::fs::remove_file(env.path("a.txt")).unwrap();
    std::os::unix::fs::symlink(&secret, env.path("a.txt")).unwrap();
    env.fake.clear_calls();
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("v1"));
}

#[tokio::test]
async fn a_symlinked_directory_is_never_listed_or_uploaded_through() {
    let mut env = env();
    env.write("d/x", "v1");
    env.settle(written("d/x"), Some(UID_A)).await;
    let outside = env.dir.path().join("outside");
    std::fs::create_dir_all(outside.join("sub")).unwrap();
    for i in 0..20 {
        std::fs::write(outside.join("sub").join(format!("f{i}")), "secret").unwrap();
    }
    std::fs::write(outside.join("x"), "secret").unwrap();
    // Not readable: any listing through the link fails (the old read_dir followed it).
    std::fs::set_permissions(outside.join("sub"), std::fs::Permissions::from_mode(0o000)).unwrap();
    std::fs::remove_dir_all(env.path("d")).unwrap();
    std::os::unix::fs::symlink(&outside, env.path("d")).unwrap();
    env.fake.clear_calls();
    for path in ["d/sub", "d/x", "d"] {
        env.syncer.upload(path, Some(UID_A)).await.unwrap();
    }
    env.settle(written("d/sub"), Some(UID_A)).await;
    env.settle(written("d"), Some(UID_A)).await;
    std::fs::set_permissions(outside.join("sub"), std::fs::Permissions::from_mode(0o700)).unwrap();
    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
    assert_eq!(env.fake.paths(), ["d/x"]);
}

#[tokio::test]
async fn a_delete_behind_a_symlinked_directory_is_not_masked_by_the_link_target() {
    let mut env = env();
    env.write("d/x", "v1");
    env.settle(written("d/x"), Some(UID_A)).await;
    let outside = env.dir.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("x"), "other").unwrap();
    std::fs::remove_dir_all(env.path("d")).unwrap();
    std::os::unix::fs::symlink(&outside, env.path("d")).unwrap();
    env.settle(deleted("d/x"), Some(UID_A)).await;
    assert!(env.fake.content("d/x").is_none());
    assert_eq!(std::fs::read_to_string(outside.join("x")).unwrap(), "other");
}
