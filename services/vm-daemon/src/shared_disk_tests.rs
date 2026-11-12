//! Unit tests of the shared disk: verifying, mounting and laying it out, and the gates that keep
//! the sync off a disk that is not mounted.

use std::io;
use std::path::Path;

use crate::host::FakeHost;
use crate::shared_disk::{
    is_mounted, may_create_state_dir, place_sync, prepare, root_ready, DiskMode, DISK_CURSOR_PATH,
    DISK_FILES, DISK_MOUNT, DISK_STATE,
};
use crate::sync::{SyncConfig, DEFAULT_CURSOR_PATH};

const DEVICE: &str = "/dev/vdd";
/// A mountinfo line of the shared disk mounted where the daemon mounts it.
const MOUNTED: &str =
    "36 25 254:48 / /var/lib/magnet/shared-disk rw,relatime shared:1 - ext4 /dev/vdd rw\n";
/// A mountinfo with only the system disk.
const SYSTEM_ONLY: &str = "25 1 254:0 / / rw,relatime shared:1 - ext4 /dev/vda rw\n";

/// A host where `DEVICE` exists and carries the shared disk's label.
fn labelled_host() -> FakeHost {
    let host = FakeHost::new();
    host.add_path(DEVICE);
    host.reply("blkid", 0, "magnet-shared\n");
    host
}

fn table(text: &str) -> impl FnOnce() -> io::Result<String> {
    let text = text.to_string();
    move || Ok(text)
}

/// The commands that lay out `files` and `state` on the mounted disk.
fn layout_lines() -> Vec<String> {
    [
        "chown root:root /var/lib/magnet/shared-disk",
        "chmod 0700 /var/lib/magnet/shared-disk",
        "groupadd --force shared",
        "mkdir -p /var/lib/magnet/shared-disk/files",
        "chown root:shared /var/lib/magnet/shared-disk/files",
        "chmod 2770 /var/lib/magnet/shared-disk/files",
        "setfacl -d -m g::rwX /var/lib/magnet/shared-disk/files",
        "mkdir -p /var/lib/magnet/shared-disk/state",
        "chown root:root /var/lib/magnet/shared-disk/state",
        "chmod 0700 /var/lib/magnet/shared-disk/state",
    ]
    .map(String::from)
    .to_vec()
}

#[tokio::test]
async fn without_a_device_the_daemon_stays_in_legacy_mode_and_runs_nothing() {
    let host = FakeHost::new();
    assert_eq!(prepare(&host, None, table(MOUNTED)).await, DiskMode::Legacy);
    assert_eq!(host.lines(), Vec::<String>::new());
}

#[tokio::test]
async fn a_labelled_disk_is_mounted_once_and_laid_out() {
    let host = labelled_host();
    let mode = prepare(&host, Some(DEVICE), table(SYSTEM_ONLY)).await;
    assert_eq!(mode, DiskMode::Mounted);
    let mut expected: Vec<String> = [
        "blkid -s LABEL -o value /dev/vdd",
        "mkdir -p -m 0700 /var/lib/magnet/shared-disk",
        "mount -t ext4 /dev/vdd /var/lib/magnet/shared-disk",
    ]
    .map(String::from)
    .to_vec();
    expected.extend(layout_lines());
    assert_eq!(host.lines(), expected);
}

#[tokio::test]
async fn a_disk_already_mounted_is_not_mounted_again() {
    let host = labelled_host();
    let mode = prepare(&host, Some(DEVICE), table(MOUNTED)).await;
    assert_eq!(mode, DiskMode::Mounted);
    let mut expected = vec!["blkid -s LABEL -o value /dev/vdd".to_string()];
    expected.extend(layout_lines());
    assert_eq!(host.lines(), expected);
}

#[tokio::test]
async fn a_missing_device_is_unavailable_and_creates_nothing() {
    let host = FakeHost::new();
    host.reply("blkid", 0, "magnet-shared\n");
    let mode = prepare(&host, Some(DEVICE), table(SYSTEM_ONLY)).await;
    let DiskMode::Unavailable(why) = mode else {
        panic!("{mode:?}");
    };
    assert!(why.contains(DEVICE), "{why}");
    assert_eq!(host.lines(), Vec::<String>::new());
}

#[tokio::test]
async fn a_device_with_another_label_is_unavailable_and_creates_nothing() {
    for (status, label) in [(0, "data\n"), (2, "")] {
        let host = FakeHost::new();
        host.add_path(DEVICE);
        host.reply("blkid", status, label);
        let mode = prepare(&host, Some(DEVICE), table(SYSTEM_ONLY)).await;
        assert!(
            matches!(&mode, DiskMode::Unavailable(why) if why.contains("label")),
            "{mode:?}"
        );
        assert_eq!(host.lines(), ["blkid -s LABEL -o value /dev/vdd"]);
    }
}

#[tokio::test]
async fn a_failed_mount_is_unavailable_and_removes_the_mount_point_it_made() {
    let host = labelled_host();
    host.reply("mount", 32, "");
    let mode = prepare(&host, Some(DEVICE), table(SYSTEM_ONLY)).await;
    assert!(matches!(mode, DiskMode::Unavailable(_)), "{mode:?}");
    assert_eq!(
        host.lines(),
        [
            "blkid -s LABEL -o value /dev/vdd",
            "mkdir -p -m 0700 /var/lib/magnet/shared-disk",
            "mount -t ext4 /dev/vdd /var/lib/magnet/shared-disk",
            "rmdir /var/lib/magnet/shared-disk",
        ]
    );
}

#[tokio::test]
async fn a_failed_mount_keeps_a_mount_point_that_was_already_there() {
    let host = labelled_host();
    host.add_path(DISK_MOUNT);
    host.reply("mount", 32, "");
    let mode = prepare(&host, Some(DEVICE), table(SYSTEM_ONLY)).await;
    assert!(matches!(mode, DiskMode::Unavailable(_)), "{mode:?}");
    assert_eq!(
        host.lines(),
        [
            "blkid -s LABEL -o value /dev/vdd",
            "mount -t ext4 /dev/vdd /var/lib/magnet/shared-disk",
        ]
    );
}

#[tokio::test]
async fn an_unreadable_mount_table_is_unavailable_and_mounts_nothing() {
    let host = labelled_host();
    let unreadable = || Err(io::Error::from(io::ErrorKind::PermissionDenied));
    let mode = prepare(&host, Some(DEVICE), unreadable).await;
    assert!(matches!(mode, DiskMode::Unavailable(_)), "{mode:?}");
    assert_eq!(host.lines(), ["blkid -s LABEL -o value /dev/vdd"]);
}

#[test]
fn only_a_mount_at_the_exact_mount_point_counts() {
    assert!(is_mounted(MOUNTED, DISK_MOUNT));
    assert!(!is_mounted(SYSTEM_ONLY, DISK_MOUNT));
    let below = "40 36 254:48 / /var/lib/magnet/shared-disk/files rw - ext4 /dev/vdd rw\n";
    assert!(!is_mounted(below, DISK_MOUNT));
    assert!(!is_mounted("", DISK_MOUNT));
}

#[test]
fn in_legacy_mode_the_sync_keeps_its_paths() {
    let mut cfg = SyncConfig::new("u1".into(), "vm1".into());
    place_sync(&mut cfg, &DiskMode::Legacy, false).unwrap();
    assert_eq!(cfg.root, Path::new("/shared"));
    assert_eq!(cfg.cursor_path, Path::new(DEFAULT_CURSOR_PATH));
}

#[test]
fn in_disk_mode_the_sync_root_and_default_state_are_on_the_disk() {
    let mut cfg = SyncConfig::new("u1".into(), "vm1".into());
    place_sync(&mut cfg, &DiskMode::Mounted, false).unwrap();
    assert_eq!(cfg.root, Path::new(DISK_FILES));
    assert_eq!(cfg.cursor_path, Path::new(DISK_CURSOR_PATH));
    assert!(Path::new(DISK_CURSOR_PATH).starts_with(DISK_STATE));
}

#[test]
fn in_disk_mode_an_explicit_state_path_is_kept() {
    let mut cfg = SyncConfig::new("u1".into(), "vm1".into());
    cfg.cursor_path = "/tmp/cursor".into();
    place_sync(&mut cfg, &DiskMode::Mounted, true).unwrap();
    assert_eq!(cfg.root, Path::new(DISK_FILES));
    assert_eq!(cfg.cursor_path, Path::new("/tmp/cursor"));
}

#[test]
fn an_unavailable_disk_refuses_the_sync() {
    let mut cfg = SyncConfig::new("u1".into(), "vm1".into());
    let err = place_sync(&mut cfg, &DiskMode::Unavailable("no disk".into()), false).unwrap_err();
    assert!(err.contains("no disk"), "{err}");
}

#[test]
fn a_root_on_the_disk_is_ready_only_while_the_disk_is_mounted() {
    assert!(root_ready(Path::new(DISK_FILES), table(MOUNTED)));
    assert!(!root_ready(Path::new(DISK_FILES), table(SYSTEM_ONLY)));
    let unreadable = || Err(io::Error::from(io::ErrorKind::NotFound));
    assert!(!root_ready(Path::new(DISK_FILES), unreadable));
    let never_read = || -> io::Result<String> { panic!("legacy roots need no mount table") };
    assert!(root_ready(Path::new("/shared"), never_read));
}

#[test]
fn the_state_directory_on_the_disk_is_never_created_by_a_write() {
    assert!(!may_create_state_dir(Path::new(DISK_STATE)));
    assert!(!may_create_state_dir(Path::new(DISK_MOUNT)));
    assert!(may_create_state_dir(Path::new("/var/lib/magnet")));
    assert!(may_create_state_dir(Path::new(
        "/var/lib/magnet/shared-disk-x"
    )));
}
