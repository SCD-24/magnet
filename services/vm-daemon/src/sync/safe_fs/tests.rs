use std::fs;
use std::os::unix::fs::symlink;

use super::*;
use crate::sync::sha_hex;

/// Why the agent-uid test skips in the VM.
const AGENT_UID_WHY: &str = "test user has an agent uid (agent VM)";

/// True when the test process runs as an agent uid.
fn runs_as_agent_uid() -> bool {
    in_agent_range(geteuid())
}

fn in_agent_range(uid: u32) -> bool {
    (MIN_AGENT_UID..=MAX_AGENT_UID).contains(&uid)
}

/// Reports a test skipped in this environment; the caller returns right after.
fn skip(test: &str, why: &str) {
    eprintln!("skipped: {test}: {why}; runs on CI");
}

#[test]
fn agent_range_is_inclusive_at_both_ends() {
    assert!(!in_agent_range(MIN_AGENT_UID - 1));
    assert!(in_agent_range(MIN_AGENT_UID));
    assert!(in_agent_range(MAX_AGENT_UID));
    assert!(!in_agent_range(MAX_AGENT_UID + 1));
}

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
fn a_file_with_several_links_no_agent_owns_counts_as_shared() {
    assert!(
        is_shared_link(&linked(libc::S_IFREG | 0o644, 0, 2)),
        "root's"
    );
    assert!(
        !is_shared_link(&linked(libc::S_IFREG | 0o644, 0, 1)),
        "one link"
    );
    assert!(
        !is_shared_link(&linked(libc::S_IFREG | 0o644, 20_001, 2)),
        "agent's"
    );
    assert!(
        !is_shared_link(&linked(libc::S_IFDIR | 0o755, 0, 3)),
        "directory"
    );
    let e = io::Error::new(io::ErrorKind::PermissionDenied, SharedLink);
    assert!(is_unusable_path(&e));
}

#[test]
fn a_hardlink_no_agent_owns_is_refused_like_a_symlink() {
    if runs_as_agent_uid() {
        skip(
            "a_hardlink_no_agent_owns_is_refused_like_a_symlink",
            AGENT_UID_WHY,
        );
        return;
    }
    assert!(
        !(MIN_AGENT_UID..=MAX_AGENT_UID).contains(&geteuid()),
        "the test user must not have an agent uid"
    );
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
