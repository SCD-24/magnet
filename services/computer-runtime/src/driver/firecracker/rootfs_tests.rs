//! Tests of `rootfs.rs`: keeping or replacing the root disk, with a real `e2fsck`.

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;

use super::super::config::tests::{base_env, parse};
use super::*;
use crate::driver::host_tools::LinuxHostTools;

const VM_ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";
/// A small ext4 image: large enough for `mkfs.ext4`, sparse on disk.
const IMAGE_BYTES: u64 = 16 << 20;
/// Bytes a guest wrote to the kept disk, in a free block `e2fsck` leaves alone.
const WRITTEN: &[u8] = b"installed with apt";
/// Where [`WRITTEN`] goes: the start of the last 4 KiB block, unused by the new filesystem.
const WRITTEN_AT: u64 = IMAGE_BYTES - 4096;

struct Rig {
    _dir: tempfile::TempDir,
    layout: VmLayout,
    image: PathBuf,
}

/// A VM layout with its root created, and a real ext4 image beside it.
async fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let mut env = base_env();
    env.insert("FIRECRACKER_STATE_DIR", dir.path().display().to_string());
    let layout = VmLayout::new(&parse(&env).unwrap(), VM_ID).unwrap();
    std::fs::create_dir_all(layout.root()).unwrap();
    let image = dir.path().join("image.ext4");
    files::create_volume(&LinuxHostTools, &image, IMAGE_BYTES)
        .await
        .unwrap();
    Rig {
        _dir: dir,
        layout,
        image,
    }
}

/// A disk copied from the image at `digest`, then written to by its guest.
async fn booted(r: &Rig, digest: &str) {
    prepare(&LinuxHostTools, &r.layout, &r.image, Some(digest), false)
        .await
        .unwrap();
    let mut disk = std::fs::OpenOptions::new()
        .write(true)
        .open(r.layout.rootfs())
        .unwrap();
    disk.seek(SeekFrom::Start(WRITTEN_AT)).unwrap();
    disk.write_all(WRITTEN).unwrap();
}

/// Whether the disk still holds what its guest wrote.
fn guest_writes_kept(r: &Rig) -> bool {
    let mut disk = std::fs::File::open(r.layout.rootfs()).unwrap();
    let mut got = vec![0u8; WRITTEN.len()];
    disk.seek(SeekFrom::Start(WRITTEN_AT)).unwrap();
    disk.read_exact(&mut got).unwrap();
    got == WRITTEN
}

fn marker(r: &Rig) -> Option<String> {
    std::fs::read_to_string(r.layout.rootfs_image()).ok()
}

#[tokio::test]
async fn a_disk_copied_from_the_current_image_is_kept() {
    let r = rig().await;
    booted(&r, "d1").await;
    assert_eq!(marker(&r).as_deref(), Some("d1"));
    prepare(&LinuxHostTools, &r.layout, &r.image, Some("d1"), false)
        .await
        .unwrap();
    assert!(guest_writes_kept(&r), "the kept disk lost its writes");
    assert_eq!(marker(&r).as_deref(), Some("d1"));
}

#[tokio::test]
async fn the_disk_is_copied_fresh_when_it_cannot_be_kept() {
    let cases: [(&str, &str, bool); 5] = [
        ("no marker", "d1", false),
        ("image changed", "d2", false),
        ("no disk", "d1", false),
        ("fresh asked", "d1", true),
        ("check fails", "d1", false),
    ];
    for (case, digest, fresh) in cases {
        let r = rig().await;
        booted(&r, "d1").await;
        match case {
            "no marker" => std::fs::remove_file(r.layout.rootfs_image()).unwrap(),
            "no disk" => std::fs::remove_file(r.layout.rootfs()).unwrap(),
            "check fails" => std::fs::write(r.layout.rootfs(), b"not ext4").unwrap(),
            _ => {}
        }
        prepare(&LinuxHostTools, &r.layout, &r.image, Some(digest), fresh)
            .await
            .unwrap();
        let (disk, image) = (std::fs::read(r.layout.rootfs()), std::fs::read(&r.image));
        assert!(disk.unwrap() == image.unwrap(), "{case}: not a fresh copy");
        assert_eq!(marker(&r).as_deref(), Some(digest), "{case}");
    }
}

#[tokio::test]
async fn an_image_without_a_digest_is_copied_fresh_and_leaves_no_marker() {
    let r = rig().await;
    booted(&r, "d1").await;
    prepare(&LinuxHostTools, &r.layout, &r.image, None, false)
        .await
        .unwrap();
    assert!(!guest_writes_kept(&r), "kept a disk of an unknown image");
    assert_eq!(marker(&r), None);
}

#[tokio::test]
async fn a_failed_copy_leaves_no_marker() {
    let mut r = rig().await;
    booted(&r, "d1").await;
    r.image = r.layout.root().join("missing.ext4");
    let err = prepare(&LinuxHostTools, &r.layout, &r.image, Some("d2"), false).await;
    assert!(err.is_err(), "copying a missing image succeeded");
    assert_eq!(marker(&r), None);
    assert!(!r.layout.rootfs_image().with_extension("image.tmp").exists());
}
