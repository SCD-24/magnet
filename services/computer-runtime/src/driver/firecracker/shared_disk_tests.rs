//! Tests of `shared_disk.rs`: its size setting, its creation on a cold boot and its survival of
//! every later one, its check, and restores of snapshots taken with and without it. A stand-in
//! `firecracker` and API, real `mkfs.ext4`, `e2fsck`, `resize2fs` and `debugfs`.

use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;

use super::super::archive::{
    self,
    tests::{env, hibernated, Env},
};
use super::super::config::tests::{base_env, parse};
use super::super::grow::filesystem_bytes;
use super::super::layout::archive_dir;
use super::super::ops::tests::{image, stand_in_cfg};
use super::super::tests::{layout, running, serve_seen, spec, Seen, ID};
use super::super::ImageDriver;
use super::*;
use crate::driver::{ColdBootReason, Restored, VmDriver, VmSpec};

const GIB: u64 = 1 << 30;
/// Where an ext4 superblock's `s_volume_name` starts in its file.
const LABEL_AT: u64 = 1024 + 0x78;
/// Bytes of `s_volume_name`.
const LABEL_LEN: usize = 16;

/// A driver over stand-ins whose shared disk is `gib`, with the requests its API saw. The API
/// socket of an earlier driver over `env` is replaced.
async fn driver(env: &Env, gib: u32) -> (ImageDriver, Seen, tokio::task::JoinHandle<()>) {
    image(env);
    let api = env.cfg.image_dir.with_file_name("api.sock");
    files::remove_now(&api).unwrap();
    let (server, seen) = serve_seen(&api, running);
    let mut cfg = stand_in_cfg(env, &api, "");
    cfg.workspace_gib = 1;
    cfg.shared_gib = gib;
    (ImageDriver::open(cfg).await.unwrap(), seen, server)
}

/// The filesystem label of the ext4 image at `path`.
fn label(path: &Path) -> String {
    let mut f = std::fs::File::open(path).unwrap();
    f.seek(SeekFrom::Start(LABEL_AT)).unwrap();
    let mut name = [0u8; LABEL_LEN];
    f.read_exact(&mut name).unwrap();
    String::from_utf8_lossy(&name)
        .trim_end_matches('\0')
        .to_string()
}

/// Runs `debugfs` with `request` on `image` (`-w` when `write`), returning its stdout.
fn debugfs(image: &Path, request: &str, write: bool) -> String {
    let mut cmd = std::process::Command::new("debugfs");
    if write {
        cmd.arg("-w");
    }
    let out = cmd.args(["-R", request]).arg(image).output().unwrap();
    assert!(out.status.success(), "debugfs {request}");
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn the_shared_size_defaults_to_ten_gib_and_zero_is_refused() {
    assert_eq!(parse(&base_env()).unwrap().shared_gib, DEFAULT_SHARED_GIB);
    assert_eq!(DEFAULT_SHARED_GIB, 10);
    let mut env = base_env();
    env.insert("FIRECRACKER_SHARED_GIB", "3".into());
    assert_eq!(parse(&env).unwrap().shared_gib, 3);
    for bad in ["0", "-1", "x"] {
        env.insert("FIRECRACKER_SHARED_GIB", bad.into());
        assert_eq!(
            parse(&env).unwrap_err().0,
            "FIRECRACKER_SHARED_GIB",
            "{bad}"
        );
    }
}

/// The first cold boot creates the labelled disk at its size; a reset, a fresh-root boot and an
/// image change keep the same file with the same content.
#[tokio::test]
async fn a_cold_boot_creates_the_shared_disk_once_and_later_boots_keep_it() {
    let env = env();
    let l = layout(&env);
    let (d, _seen, server) = driver(&env, 1).await;
    d.start(&spec(ID)).await.unwrap();
    let disk = l.shared_disk();
    assert_eq!(label(&disk), LABEL);
    assert_eq!(std::fs::metadata(&disk).unwrap().len(), GIB);
    let marker = env.cfg.image_dir.with_file_name("marker");
    std::fs::write(&marker, b"kept").unwrap();
    let write = format!("write {} marker", marker.display());
    debugfs(&disk, &write, true);
    let inode = std::fs::metadata(&disk).unwrap().ino();
    d.stop(&spec(ID)).await.unwrap();

    let new_image = env.cfg.image_dir.join("base-2");
    std::fs::create_dir_all(&new_image).unwrap();
    std::fs::write(new_image.join("vmlinux"), b"kernel").unwrap();
    std::fs::write(new_image.join("rootfs.ext4"), b"rootfs 2").unwrap();
    let fresh = VmSpec {
        fresh_root: true,
        ..spec(ID)
    };
    let changed = VmSpec {
        image_version: "base-2".into(),
        ..spec(ID)
    };
    for vm in [spec(ID), fresh, changed] {
        d.reset(&vm).await.unwrap();
        assert_eq!(std::fs::metadata(&disk).unwrap().ino(), inode, "{vm:?}");
        assert_eq!(debugfs(&disk, "cat /marker", false), "kept", "{vm:?}");
        assert_eq!(label(&disk), LABEL);
        d.stop(&vm).await.unwrap();
    }
    assert!(!disk.with_extension("ext4.corrupt").exists());
    assert!(!disk.with_extension("ext4.tmp").exists());
    server.abort();
}

/// A larger setting grows the disk on the next cold boot; a smaller one never shrinks it.
#[tokio::test]
async fn a_larger_size_grows_the_shared_disk_and_a_smaller_one_never_shrinks_it() {
    let env = env();
    let l = layout(&env);
    let (d, _seen, server) = driver(&env, 1).await;
    d.start(&spec(ID)).await.unwrap();
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
    drop(d);

    let (d, _seen, server) = driver(&env, 2).await;
    d.reset(&spec(ID)).await.unwrap();
    assert_eq!(filesystem_bytes(&l.shared_disk()).unwrap(), Some(2 * GIB));
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
    drop(d);

    let (d, _seen, server) = driver(&env, 1).await;
    d.reset(&spec(ID)).await.unwrap();
    assert_eq!(std::fs::metadata(l.shared_disk()).unwrap().len(), 2 * GIB);
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}

/// A disk the check cannot repair is moved aside (over an older one) and a fresh labelled disk
/// takes its place before the boot attaches it.
#[tokio::test]
async fn a_disk_that_fails_the_check_is_set_aside_and_replaced() {
    let env = env();
    let l = layout(&env);
    let (d, _seen, server) = driver(&env, 1).await;
    std::fs::create_dir_all(l.root()).unwrap();
    let (disk, corrupt) = (
        l.shared_disk(),
        l.shared_disk().with_extension("ext4.corrupt"),
    );
    std::fs::write(&disk, vec![0u8; 8192]).unwrap();
    std::fs::write(&corrupt, b"older").unwrap();
    d.start(&spec(ID)).await.unwrap();
    assert_eq!(std::fs::read(&corrupt).unwrap(), vec![0u8; 8192]);
    assert_eq!(label(&disk), LABEL);
    assert_eq!(std::fs::metadata(&disk).unwrap().len(), GIB);
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}

/// A snapshot from before the shared disk restores with no disk and creates none; one naming the
/// disk restores over the disk as it is; one naming the disk while the disk is missing is
/// refused before any VMM is launched, and the restore cold-boots instead, which creates a fresh
/// labelled disk.
#[tokio::test]
async fn a_snapshot_naming_a_missing_shared_disk_cold_boots_with_a_fresh_disk() {
    for (names_it, present) in [(false, false), (true, true), (true, false)] {
        let env = env();
        let l = layout(&env);
        hibernated(&l, true);
        let disk = l.shared_disk();
        if names_it {
            let mut state = std::fs::read(l.snapshot_vmstate()).unwrap();
            let api = l.api_path(&disk).unwrap();
            state.extend(format!(" {}", api.display()).as_bytes());
            std::fs::write(l.snapshot_vmstate(), state).unwrap();
        }
        if present {
            std::fs::write(&disk, b"shared").unwrap();
        }
        let (d, seen, server) = driver(&env, 1).await;
        let restored = d.restore(&spec(ID)).await.unwrap();
        let case = format!("names_it={names_it} present={present}");
        if present || !names_it {
            assert_eq!(restored, Restored::Guest, "{case}");
            assert_eq!(disk.is_file(), present, "{case}");
            if present {
                assert_eq!(std::fs::read(&disk).unwrap(), b"shared", "{case}");
            }
        } else {
            assert_eq!(
                restored,
                Restored::ColdBoot(ColdBootReason::SnapshotRefused),
                "{case}"
            );
            let loaded = seen
                .lock()
                .unwrap()
                .iter()
                .any(|r| r.contains("/snapshot/load"));
            assert!(!loaded, "{case}: a snapshot was loaded");
            assert!(
                !archive::has_snapshot(&l),
                "{case}: the snapshot is dropped"
            );
            assert_eq!(
                label(&disk),
                LABEL,
                "{case}: the cold boot makes a fresh disk"
            );
        }
        d.stop(&spec(ID)).await.unwrap();
        server.abort();
    }
}

/// An archive without the shared disk, in an older runtime's manifest (no shared disk key),
/// restores by a cold boot that creates a fresh labelled disk.
#[tokio::test]
async fn restoring_an_archive_without_the_shared_disk_boots_with_a_fresh_one() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, false);
    let (d, _seen, server) = driver(&env, 1).await;
    d.archive(&spec(ID)).await.unwrap();
    let manifest = archive_dir(&env.cfg, ID).unwrap().join(archive::MANIFEST);
    let mut raw: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
    let key = raw.as_object_mut().unwrap().remove(archive::SHARED_KEY);
    assert!(key.unwrap().is_null(), "archived without a disk");
    std::fs::write(&manifest, raw.to_string()).unwrap();
    assert_eq!(
        d.restore_archived(&spec(ID)).await.unwrap(),
        Restored::ColdBoot(ColdBootReason::NoSnapshot)
    );
    assert_eq!(label(&l.shared_disk()), LABEL);
    assert_eq!(std::fs::metadata(l.shared_disk()).unwrap().len(), GIB);
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}
