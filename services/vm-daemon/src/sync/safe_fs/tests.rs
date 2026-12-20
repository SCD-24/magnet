use std::fs;
use std::os::unix::fs::symlink;

use super::*;
use crate::sync::sha_hex;

fn stat(mode: u32, uid: u32) -> libc::stat {
    // SAFETY: an all-zero stat is a valid value of the plain C struct.
    let mut st: libc::stat = unsafe { MaybeUninit::zeroed().assume_init() };
    st.st_mode = mode;
    st.st_uid = uid;
    st.st_nlink = 1;
    st
}

fn linked(mode: u32, uid: u32, nlink: libc::nlink_t) -> libc::stat {
    let mut st = stat(mode, uid);
    st.st_nlink = nlink;
    st
}

fn names(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

#[test]
fn only_a_fresh_directory_of_this_user_counts_as_made_here() {
    assert!(is_fresh_own_dir(&stat(libc::S_IFDIR | 0o700, 0), 0));
    assert!(
        !is_fresh_own_dir(&stat(libc::S_IFDIR | 0o700, 20_001), 0),
        "agent's"
    );
    assert!(
        is_fresh_own_dir(&stat(libc::S_IFDIR | 0o2700, 0), 0),
        "setgid parent"
    );
    assert!(
        !is_fresh_own_dir(&stat(libc::S_IFDIR | 0o2770, 0), 0),
        "pre-existing"
    );
    assert!(!is_fresh_own_dir(&stat(libc::S_IFREG | 0o700, 0), 0));
}

#[test]
fn a_swapped_directory_is_an_unusable_path() {
    let e = io::Error::new(io::ErrorKind::PermissionDenied, NotOurDir);
    assert!(is_unusable_path(&e));
    assert!(is_unusable_path(&io::Error::from_raw_os_error(
        libc::EISDIR
    )));
    assert!(!is_unusable_path(&io::Error::from_raw_os_error(
        libc::EACCES
    )));
    assert!(!is_unusable_path(&io::Error::from_raw_os_error(
        libc::ENOSPC
    )));
}

#[test]
fn a_regular_file_with_several_links_is_refused_whoever_owns_it() {
    for uid in [0, 20_001] {
        assert!(
            is_multiply_linked(&linked(libc::S_IFREG | 0o644, uid, 2)),
            "uid {uid}"
        );
    }
    assert!(
        !is_multiply_linked(&linked(libc::S_IFREG | 0o644, 0, 1)),
        "one link"
    );
    assert!(
        !is_multiply_linked(&linked(libc::S_IFDIR | 0o755, 0, 3)),
        "directory"
    );
    let e = io::Error::new(io::ErrorKind::PermissionDenied, MultiplyLinked);
    assert!(is_unusable_path(&e));
}

#[test]
fn a_file_with_several_links_is_refused_on_open_and_read() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("own"), b"secret").unwrap();
    fs::write(dir.path().join("single"), b"fine").unwrap();
    fs::hard_link(dir.path().join("own"), dir.path().join("link")).unwrap();
    for rel in ["own", "link"] {
        let e = open_read(dir.path(), rel).unwrap_err();
        assert!(is_unusable_path(&e), "{rel}: {e}");
        let e = read_file(dir.path(), rel, 1024).unwrap_err();
        assert!(is_unusable_path(&e), "{rel}: {e}");
    }
    let read = read_file(dir.path(), "single", 1024).unwrap().unwrap();
    assert_eq!(read.bytes, b"fine");

    fs::remove_file(dir.path().join("link")).unwrap();
    let read = read_file(dir.path(), "own", 1024).unwrap().unwrap();
    assert_eq!(read.bytes, b"secret");
}

#[test]
fn list_files_returns_nested_entries_and_never_descends_into_a_symlink() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("secret.txt"), b"x").unwrap();
    fs::create_dir_all(dir.path().join("a/b")).unwrap();
    fs::write(dir.path().join("a/b/c.txt"), b"c").unwrap();
    fs::write(dir.path().join("top.txt"), b"t").unwrap();
    symlink(outside.path(), dir.path().join("link")).unwrap();
    symlink(outside.path(), dir.path().join("a/inner")).unwrap();

    let all = list_files(dir.path(), "").unwrap();
    let got: Vec<(&str, bool)> = all.iter().map(|e| (e.rel.as_str(), e.is_file)).collect();
    assert_eq!(
        got,
        [
            ("a", false),
            ("a/b", false),
            ("a/b/c.txt", true),
            ("a/inner", false),
            ("link", false),
            ("top.txt", true),
        ]
    );
    assert!(all.iter().all(|e| e.uid == geteuid()));

    let sub: Vec<String> = list_files(dir.path(), "a")
        .unwrap()
        .into_iter()
        .map(|e| e.rel)
        .collect();
    assert_eq!(sub, ["a/b", "a/b/c.txt", "a/inner"]);
    let e = list_files(dir.path(), "link").unwrap_err();
    assert!(is_unusable_path(&e), "{e}");
}

#[test]
fn remove_file_if_removes_only_the_expected_content() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("f"), b"v1").unwrap();
    assert!(!remove_file_if(dir.path(), "f", &sha_hex(b"v0")).unwrap());
    assert_eq!(fs::read(dir.path().join("f")).unwrap(), b"v1");

    fs::write(outside.path().join("t"), b"v1").unwrap();
    symlink(outside.path().join("t"), dir.path().join("s")).unwrap();
    assert!(!remove_file_if(dir.path(), "s", &sha_hex(b"v1")).unwrap());
    assert!(dir.path().join("s").symlink_metadata().is_ok());
    assert!(!remove_file_if(dir.path(), "missing/f", &sha_hex(b"v1")).unwrap());

    assert!(remove_file_if(dir.path(), "f", &sha_hex(b"v1")).unwrap());
    assert!(!dir.path().join("f").exists());
    assert_eq!(fs::read(outside.path().join("t")).unwrap(), b"v1");
}

#[test]
fn rename_noreplace_refuses_an_existing_target_and_symlinked_parents() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("a"), b"a").unwrap();
    fs::write(dir.path().join("b"), b"b").unwrap();
    let e = rename_noreplace(dir.path(), "a", "b").unwrap_err();
    assert_eq!(e.kind(), io::ErrorKind::AlreadyExists);
    assert_eq!(fs::read(dir.path().join("a")).unwrap(), b"a");
    assert_eq!(fs::read(dir.path().join("b")).unwrap(), b"b");

    symlink(outside.path(), dir.path().join("link")).unwrap();
    let e = rename_noreplace(dir.path(), "a", "link/a").unwrap_err();
    assert!(is_unusable_path(&e), "{e}");
    assert_eq!(names(outside.path()), Vec::<String>::new());

    rename_noreplace(dir.path(), "a", "c").unwrap();
    assert_eq!(names(dir.path()), ["b", "c", "link"]);
}

#[test]
fn write_file_if_replaces_only_the_expected_target() {
    let dir = tempfile::tempdir().unwrap();
    let write = |expect| write_file_if(dir.path(), "f", b"new", 0o644, 0o755, None, expect);
    fs::write(dir.path().join("f"), b"current").unwrap();

    let e = write(Expect::Sha(sha_hex(b"stale"))).unwrap_err();
    assert!(is_changed(&e) && !is_unusable_path(&e), "{e}");
    let e = write(Expect::Absent).unwrap_err();
    assert!(is_changed(&e), "{e}");
    assert_eq!(fs::read(dir.path().join("f")).unwrap(), b"current");
    assert_eq!(names(dir.path()), ["f"], "no temp file left");

    write(Expect::Sha(sha_hex(b"current"))).unwrap();
    assert_eq!(fs::read(dir.path().join("f")).unwrap(), b"new");
    fs::remove_file(dir.path().join("f")).unwrap();
    write(Expect::Absent).unwrap();
    assert_eq!(fs::read(dir.path().join("f")).unwrap(), b"new");
}

#[test]
fn write_file_if_treats_a_symlink_target_as_not_the_expected_file() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("t"), b"current").unwrap();
    symlink(outside.path().join("t"), dir.path().join("f")).unwrap();
    let e = write_file_if(
        dir.path(),
        "f",
        b"new",
        0o644,
        0o755,
        None,
        Expect::Sha(sha_hex(b"current")),
    )
    .unwrap_err();
    assert!(is_changed(&e), "{e}");
    assert_eq!(fs::read(outside.path().join("t")).unwrap(), b"current");
    assert_eq!(names(dir.path()), ["f"]);
}

#[test]
fn write_file_if_syncs_the_file_before_the_rename_and_the_directory_after_it() {
    use super::write::order::{take, Step};
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("sub")).unwrap();
    take();
    write_file_if(
        dir.path(),
        "sub/old",
        b"x",
        0o644,
        0o755,
        None,
        Expect::Absent,
    )
    .unwrap();
    assert_eq!(take(), [Step::SyncFile, Step::Rename, Step::SyncDir]);
    let replace = Expect::Sha(sha_hex(b"x"));
    write_file_if(dir.path(), "sub/old", b"y", 0o644, 0o755, None, replace).unwrap();
    assert_eq!(take(), [Step::SyncFile, Step::Rename, Step::SyncDir]);
    assert_eq!(fs::read(dir.path().join("sub/old")).unwrap(), b"y");

    let stale = Expect::Sha(sha_hex(b"stale"));
    let e = write_file_if(dir.path(), "sub/old", b"z", 0o644, 0o755, None, stale).unwrap_err();
    assert!(is_changed(&e), "{e}");
    assert_eq!(take(), [Step::SyncFile]);
}

#[test]
fn shared_file_mode_adds_group_rw_keeps_exec_and_strips_other() {
    assert_eq!(perms::shared_file_mode(0o600), 0o660);
    assert_eq!(perms::shared_file_mode(0o700), 0o770);
    assert_eq!(perms::shared_file_mode(0o644), 0o660);
    assert_eq!(perms::shared_file_mode(0o755), 0o770);
    assert_eq!(perms::shared_file_mode(0o400), 0o660);
    assert_eq!(perms::shared_file_mode(0o4755), 0o770);
}

#[test]
fn normalize_tree_repairs_modes_without_following_symlinks_or_hardlinks() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let outside_file = outside.path().join("secret");
    fs::write(&outside_file, b"s").unwrap();
    fs::set_permissions(&outside_file, fs::Permissions::from_mode(0o600)).unwrap();

    let sub = dir.path().join("zoho/nested");
    fs::create_dir_all(&sub).unwrap();
    let plain = sub.join("note.md");
    let script = sub.join("run.sh");
    let hard = sub.join("linked");
    fs::write(&plain, b"hi").unwrap();
    fs::write(&script, b"#!/bin/sh").unwrap();
    fs::write(&hard, b"h").unwrap();
    fs::hard_link(&hard, sub.join("linked2")).unwrap();
    symlink(&outside_file, sub.join("sym_file")).unwrap();
    symlink(outside.path(), dir.path().join("sym_dir")).unwrap();

    fs::set_permissions(&plain, fs::Permissions::from_mode(0o600)).unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&hard, fs::Permissions::from_mode(0o600)).unwrap();
    fs::set_permissions(&sub, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(dir.path().join("zoho"), fs::Permissions::from_mode(0o700)).unwrap();

    normalize_tree(dir.path(), "", 0o770, None).unwrap();

    assert_eq!(
        fs::metadata(dir.path().join("zoho")).unwrap().mode() & 0o777,
        0o770
    );
    assert_eq!(fs::metadata(&sub).unwrap().mode() & 0o777, 0o770);
    assert_eq!(fs::metadata(&plain).unwrap().mode() & 0o777, 0o660);
    assert_eq!(fs::metadata(&script).unwrap().mode() & 0o777, 0o770);
    assert_eq!(fs::metadata(&hard).unwrap().mode() & 0o777, 0o600);
    assert_eq!(fs::metadata(&outside_file).unwrap().mode() & 0o777, 0o600);
}

#[test]
fn normalize_path_repairs_ancestors_and_target_subtree() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let dir = tempfile::tempdir().unwrap();
    let nested = dir.path().join("rooms/r1/work");
    fs::create_dir_all(&nested).unwrap();
    let draft = nested.join("pr.md");
    fs::write(&draft, b"draft").unwrap();
    fs::set_permissions(&draft, fs::Permissions::from_mode(0o600)).unwrap();
    fs::set_permissions(&nested, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(
        dir.path().join("rooms/r1"),
        fs::Permissions::from_mode(0o700),
    )
    .unwrap();

    normalize_path(dir.path(), "rooms/r1/work/pr.md", 0o770, None).unwrap();

    assert_eq!(
        fs::metadata(dir.path().join("rooms/r1")).unwrap().mode() & 0o777,
        0o770
    );
    assert_eq!(fs::metadata(&nested).unwrap().mode() & 0o777, 0o770);
    assert_eq!(fs::metadata(&draft).unwrap().mode() & 0o777, 0o660);
}
