//! Tests of [`remove_owned`]: what it removes, and the symlinks and foreign homes it refuses.

use std::fs;
use std::os::unix::fs::symlink;
use std::path::Path;

use super::{is_refused, remove_owned, Removal, MAX_DEPTH};

const USER: &str = "agent-01arz3ndektsv4rrffq69g5faw";
const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAY";

/// Accepts any owner: the temp dirs are the test user's.
fn anyone(_: u32) -> bool {
    true
}

/// A home root holding `USER`'s home with `~/scratch`, and a folder outside it.
fn fixture() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
    let root = tempfile::tempdir().unwrap();
    let scratch = root.path().join(USER).join("scratch");
    fs::create_dir_all(&scratch).unwrap();
    let outside = root.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("keep"), "x").unwrap();
    (root, scratch, outside)
}

fn clear(root: &Path) -> std::io::Result<Removal> {
    remove_owned(root, USER, "scratch", TASK, anyone)
}

#[test]
fn a_nested_folder_is_removed_and_its_siblings_are_kept() {
    let (root, scratch, _) = fixture();
    let task = scratch.join(TASK);
    fs::create_dir_all(task.join("a/b")).unwrap();
    fs::write(task.join("a/b/f"), "x").unwrap();
    fs::write(task.join("g"), "x").unwrap();
    fs::create_dir(scratch.join("other")).unwrap();

    assert_eq!(clear(root.path()).unwrap(), Removal::Removed);
    assert!(!task.exists());
    assert!(scratch.join("other").is_dir());
    assert_eq!(clear(root.path()).unwrap(), Removal::Missing);
}

#[test]
fn a_symlink_inside_is_removed_as_a_link_and_never_followed() {
    let (root, scratch, outside) = fixture();
    let task = scratch.join(TASK);
    fs::create_dir(&task).unwrap();
    symlink(&outside, task.join("link")).unwrap();

    assert_eq!(clear(root.path()).unwrap(), Removal::Removed);
    assert!(!task.exists());
    assert!(outside.join("keep").is_file());
}

#[test]
fn a_task_entry_that_is_a_symlink_is_removed_as_a_link() {
    let (root, scratch, outside) = fixture();
    symlink(&outside, scratch.join(TASK)).unwrap();

    assert_eq!(clear(root.path()).unwrap(), Removal::Removed);
    assert!(fs::symlink_metadata(scratch.join(TASK)).is_err());
    assert!(outside.join("keep").is_file());
}

#[test]
fn a_symlinked_scratch_or_home_is_refused_and_its_target_kept() {
    let (root, scratch, outside) = fixture();
    fs::create_dir(outside.join(TASK)).unwrap();
    fs::remove_dir(&scratch).unwrap();
    symlink(&outside, &scratch).unwrap();
    assert!(is_refused(&clear(root.path()).unwrap_err()));
    assert!(outside.join(TASK).is_dir());

    let home = root.path().join(USER);
    fs::remove_file(&scratch).unwrap();
    fs::remove_dir(&home).unwrap();
    symlink(&outside, &home).unwrap();
    fs::create_dir(outside.join("scratch")).unwrap();
    fs::create_dir(outside.join("scratch").join(TASK)).unwrap();
    assert!(is_refused(&clear(root.path()).unwrap_err()));
    assert!(outside.join("scratch").join(TASK).is_dir());
}

#[test]
fn a_home_whose_owner_is_not_accepted_is_refused() {
    let (root, scratch, _) = fixture();
    fs::create_dir(scratch.join(TASK)).unwrap();
    let refused = remove_owned(root.path(), USER, "scratch", TASK, |_| false).unwrap_err();
    assert!(is_refused(&refused));
    assert!(scratch.join(TASK).is_dir());
}

#[test]
fn a_missing_home_or_scratch_has_nothing_to_remove() {
    let (root, scratch, _) = fixture();
    fs::remove_dir(&scratch).unwrap();
    assert_eq!(clear(root.path()).unwrap(), Removal::Missing);
    fs::remove_dir(root.path().join(USER)).unwrap();
    assert_eq!(clear(root.path()).unwrap(), Removal::Missing);
}

#[test]
fn a_tree_deeper_than_the_cap_is_refused() {
    let (root, scratch, _) = fixture();
    let mut deep = scratch.join(TASK);
    for _ in 0..=MAX_DEPTH {
        deep = deep.join("d");
    }
    fs::create_dir_all(&deep).unwrap();
    assert!(is_refused(&clear(root.path()).unwrap_err()));
}
