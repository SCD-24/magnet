//! Tests of `archive.rs` on tempdirs: round trips, idempotency, interrupted and dropped calls,
//! manifest completeness and sparse copies.

use std::time::Duration;

use super::super::config::tests::{base_env, parse};
use super::super::files::tests::{blocks, sparse_file};
use super::super::identity::tests::issuer_files;
use super::super::renewal::tests::expires_in;
use super::*;
use crate::driver::host_tools::LinuxHostTools;

#[path = "archive_shared_tests.rs"]
mod shared;

const ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";
const OTHER: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCE";

pub(crate) struct Env {
    _dir: tempfile::TempDir,
    pub(crate) cfg: FirecrackerConfig,
}

/// An unjailed, network-less config with `state/`, `images/` and `cold/` (holding the cold-tier
/// marker) in a tempdir, and a throwaway issuer CA and trust bundle ([`issuer_files`]).
pub(crate) fn env() -> Env {
    let dir = tempfile::tempdir().unwrap();
    let mut env = base_env();
    for (key, name) in [
        ("FIRECRACKER_STATE_DIR", "state"),
        ("FIRECRACKER_IMAGE_DIR", "images"),
        ("FIRECRACKER_ARCHIVE_DIR", "cold"),
    ] {
        let path = dir.path().join(name);
        std::fs::create_dir(&path).unwrap();
        env.insert(key, path.display().to_string());
    }
    std::fs::write(dir.path().join("cold").join(COLD_TIER_MARKER), b"").unwrap();
    issuer_files(dir.path(), &mut env);
    Env {
        cfg: parse(&env).unwrap(),
        _dir: dir,
    }
}

/// Writes a sparse workspace volume, a volume id and, when `snapshot`, a rootfs copy, snapshot
/// files and the config drive with an identity a week from expiry, as a hibernated VM leaves
/// them (its `vmstate` naming the config drive).
pub(crate) fn hibernated(layout: &VmLayout, snapshot: bool) {
    std::fs::create_dir_all(layout.snapshot_dir()).unwrap();
    sparse_file(&layout.workspace());
    std::fs::write(layout.volume_id(), "VOL1").unwrap();
    if snapshot {
        std::fs::write(layout.rootfs(), b"rootfs").unwrap();
        std::fs::write(layout.config_drive(), b"config").unwrap();
        expires_in(layout, 7 * 24 * 60 * 60);
        let drive = layout.api_path(&layout.config_drive()).unwrap();
        let vmstate = format!("vmstate {}", drive.display());
        std::fs::write(layout.snapshot_vmstate(), vmstate).unwrap();
        std::fs::write(layout.snapshot_mem(), b"memory").unwrap();
    }
}

fn layout(env: &Env) -> VmLayout {
    VmLayout::new(&env.cfg, ID).unwrap()
}

fn guard(layout: &VmLayout) -> OpGuard {
    crate::driver::firecracker::launcher::test_guard(layout)
}

async fn archive_ok(env: &Env, layout: &VmLayout) {
    let mut g = guard(layout);
    archive(&LinuxHostTools, &env.cfg, layout, &mut g)
        .await
        .unwrap();
    g.disarm();
}

async fn fetch_ok(env: &Env, layout: &VmLayout, with_snapshot: bool) {
    let manifest = complete(&env.cfg, ID).unwrap().unwrap();
    let mut g = guard(layout);
    fetch(
        &LinuxHostTools,
        &env.cfg,
        layout,
        &manifest,
        with_snapshot,
        &mut g,
    )
    .await
    .unwrap();
    g.disarm();
}

fn cold(env: &Env) -> PathBuf {
    archive_dir(&env.cfg, ID).unwrap()
}

/// The names in `dir`, sorted, without the cold-tier marker.
fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| n != COLD_TIER_MARKER)
        .collect();
    names.sort();
    names
}

#[test]
fn archive_names_match_the_vm_layout() {
    let env = env();
    let l = layout(&env);
    let root = l.root();
    assert_eq!(root.join(VOLUME), l.workspace());
    assert_eq!(root.join(VOLUME_ID), l.volume_id());
    assert_eq!(root.join(ROOTFS), l.rootfs());
    assert_eq!(root.join(VMSTATE), l.snapshot_vmstate());
    assert_eq!(root.join(MEM), l.snapshot_mem());
    assert_eq!(root.join(SHARED), l.shared_disk());
}

#[tokio::test]
async fn a_snapshot_round_trips_through_cold_storage_and_stays_sparse() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    let volume = std::fs::read(l.workspace()).unwrap();
    let before = blocks(&l.workspace());

    archive_ok(&env, &l).await;
    for p in [l.workspace(), l.volume_id(), l.rootfs(), l.snapshot_dir()] {
        assert!(!p.exists(), "{} left behind", p.display());
    }
    assert!(archived(&env.cfg, &l).unwrap());
    let manifest = complete(&env.cfg, ID).unwrap().unwrap();
    assert!(manifest.has_snapshot && manifest.has_volume());
    assert_eq!(manifest.files.len(), 5);
    assert!(
        blocks(&cold(&env).join(VOLUME)) <= before,
        "archive copy is not sparse"
    );
    assert_eq!(
        archived_volume_id(&env.cfg, ID).unwrap().as_deref(),
        Some("VOL1")
    );

    fetch_ok(&env, &l, true).await;
    assert_eq!(std::fs::read(l.workspace()).unwrap(), volume);
    assert!(
        blocks(&l.workspace()) <= before,
        "restored volume is not sparse"
    );
    assert_eq!(std::fs::read(l.snapshot_mem()).unwrap(), b"memory");
    assert_eq!(std::fs::read(l.rootfs()).unwrap(), b"rootfs");
    assert!(has_snapshot(&l));
    assert!(!archived(&env.cfg, &l).unwrap());
    assert!(
        complete(&env.cfg, ID).unwrap().is_some(),
        "fetch keeps the archive"
    );
    assert!(!entries(l.root()).iter().any(|n| n.ends_with(STAGED)));

    discard(&env.cfg, ID).await.unwrap();
    assert!(!cold(&env).exists());
}

#[tokio::test]
async fn a_cold_boot_fetch_brings_back_only_the_volume() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    archive_ok(&env, &l).await;
    fetch_ok(&env, &l, false).await;
    assert!(l.workspace().exists());
    assert_eq!(std::fs::read_to_string(l.volume_id()).unwrap(), "VOL1");
    assert!(!has_snapshot(&l) && !l.rootfs().exists());
}

#[tokio::test]
async fn archiving_twice_is_idempotent() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, false);
    archive_ok(&env, &l).await;
    let manifest = complete(&env.cfg, ID).unwrap().unwrap();
    assert!(!manifest.has_snapshot);
    archive_ok(&env, &l).await;
    assert_eq!(complete(&env.cfg, ID).unwrap().unwrap(), manifest);
    assert_eq!(entries(&env.cfg.archive_dir), [ID]);
}

#[tokio::test]
async fn local_leftovers_beside_a_complete_archive_are_cleared() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    archive_ok(&env, &l).await;
    std::fs::create_dir_all(l.snapshot_dir()).unwrap();
    std::fs::write(l.volume_id(), "VOL1").unwrap();
    std::fs::write(l.snapshot_mem(), b"stale").unwrap();
    archive_ok(&env, &l).await;
    assert!(!l.volume_id().exists() && !l.snapshot_dir().exists());
    assert!(complete(&env.cfg, ID).unwrap().unwrap().has_snapshot);
}

#[tokio::test]
async fn a_local_volume_beside_an_archive_is_archived_again() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    archive_ok(&env, &l).await;
    hibernated(&l, false);
    std::fs::write(l.volume_id(), "VOL2").unwrap();
    archive_ok(&env, &l).await;
    let manifest = complete(&env.cfg, ID).unwrap().unwrap();
    assert!(!manifest.has_snapshot, "the newer local state wins");
    assert_eq!(
        archived_volume_id(&env.cfg, ID).unwrap().as_deref(),
        Some("VOL2")
    );
    assert!(!cold(&env).join(MEM).exists());
}

#[tokio::test]
async fn a_vm_without_a_volume_archives_as_empty() {
    let env = env();
    let l = layout(&env);
    archive_ok(&env, &l).await;
    let manifest = complete(&env.cfg, ID).unwrap().unwrap();
    assert!(manifest.files.is_empty() && !manifest.has_volume());
    assert!(archived(&env.cfg, &l).unwrap());
    fetch_ok(&env, &l, true).await;
    assert!(!l.workspace().exists());
}

#[tokio::test]
async fn interrupted_tmp_dirs_are_removed_by_the_next_archive() {
    let env = env();
    let l = layout(&env);
    let stale = env.cfg.archive_dir.join(format!("{ID}.tmp-01OLD"));
    let foreign = env.cfg.archive_dir.join(format!("{OTHER}.tmp-01OLD"));
    for dir in [&stale, &foreign] {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join(VOLUME), b"partial").unwrap();
    }
    hibernated(&l, false);
    archive_ok(&env, &l).await;
    assert!(!stale.exists());
    assert!(
        foreign.exists(),
        "another vm's tmp dir is not ours to remove"
    );
}

#[tokio::test]
async fn a_dropped_archive_leaves_the_local_files_and_no_archive() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    let call = async {
        let mut g = guard(&l);
        archive(&LinuxHostTools, &env.cfg, &l, &mut g)
            .await
            .unwrap();
        g.disarm();
    };
    // Polled once: the copy is under way when the call is dropped.
    tokio::time::timeout(Duration::ZERO, call)
        .await
        .expect_err("the archive finished in one poll");
    assert!(!cold(&env).exists());
    assert!(l.workspace().exists() && has_snapshot(&l));
    archive_ok(&env, &l).await;
    assert!(archived(&env.cfg, &l).unwrap());
    assert_eq!(entries(&env.cfg.archive_dir), [ID]);
}

#[tokio::test]
async fn a_directory_without_a_manifest_is_not_an_archive() {
    let env = env();
    let l = layout(&env);
    std::fs::create_dir_all(cold(&env)).unwrap();
    std::fs::write(cold(&env).join(VOLUME), b"partial").unwrap();
    assert!(complete(&env.cfg, ID).unwrap().is_none());
    assert!(!archived(&env.cfg, &l).unwrap());

    hibernated(&l, false);
    archive_ok(&env, &l).await;
    assert!(complete(&env.cfg, ID).unwrap().unwrap().has_volume());
    assert_ne!(std::fs::read(cold(&env).join(VOLUME)).unwrap(), b"partial");
}

#[tokio::test]
async fn bad_manifests_and_corrupt_copies_are_refused() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, false);
    archive_ok(&env, &l).await;
    let manifest = complete(&env.cfg, ID).unwrap().unwrap();

    std::fs::write(cold(&env).join(VOLUME_ID), "VOLX").unwrap();
    let mut g = guard(&l);
    let err = fetch(&LinuxHostTools, &env.cfg, &l, &manifest, true, &mut g)
        .await
        .unwrap_err();
    drop(g);
    assert!(err.message().contains("checksum"), "{err}");
    assert!(!l.workspace().exists());
    assert!(!entries(l.root()).iter().any(|n| n.ends_with(STAGED)));

    let mut bad = manifest.to_json();
    bad["files"][0]["path"] = "../../etc/passwd".into();
    std::fs::write(cold(&env).join(MANIFEST), bad.to_string()).unwrap();
    assert!(complete(&env.cfg, ID)
        .unwrap_err()
        .message()
        .contains("invalid manifest"));
    let mut other = manifest.to_json();
    other["vm_id"] = OTHER.into();
    std::fs::write(cold(&env).join(MANIFEST), other.to_string()).unwrap();
    assert!(complete(&env.cfg, ID).is_err());
}

/// Every pack error is classified: integrity failures make the snapshot unusable, an owner
/// mismatch is its own reason, and only i/o and a poisoned reader are transient. The match is
/// exhaustive, so a new variant fails the build until it is added here and in
/// [`classify_pack_error`].
#[test]
fn every_pack_error_is_classified() {
    use crate::snapshot_pack::PackError as P;
    let rejected = Some(ColdBootReason::SnapshotRejected);
    let all = [
        (P::BadMagic, rejected),
        (P::UnsupportedMajor(3), rejected),
        (P::ManifestDigest, rejected),
        (P::OwnerMismatch, Some(ColdBootReason::OwnerMismatch)),
        (P::FrameDigest { index: 1 }, rejected),
        (
            P::BlobDigest {
                name: "vmstate".into(),
            },
            rejected,
        ),
        (P::Truncated, rejected),
        (P::Bounds("frame"), rejected),
        (P::Malformed("manifest"), rejected),
        (P::Decompress { index: 2 }, rejected),
        (P::MissingBlob("vmstate".into()), rejected),
        (P::Poisoned, None),
        (P::Io(std::io::Error::other("disk")), None),
    ];
    for (error, want) in &all {
        match error {
            P::BadMagic
            | P::UnsupportedMajor(_)
            | P::ManifestDigest
            | P::OwnerMismatch
            | P::FrameDigest { .. }
            | P::BlobDigest { .. }
            | P::Truncated
            | P::Bounds(_)
            | P::Malformed(_)
            | P::Decompress { .. }
            | P::MissingBlob(_)
            | P::Poisoned
            | P::Io(_) => (),
        }
        assert_eq!(classify_pack_error(error), *want, "{error}");
    }
}

/// A quarantine moves the snapshot (and only it) beside the VM's root, keeps its bytes, keeps at
/// most one per VM (a second one replaces the first, in the same second or later), and
/// destroying the VM deletes it.
#[tokio::test]
async fn a_quarantined_snapshot_is_kept_aside_and_destroy_deletes_it() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    let mem = std::fs::read(l.snapshot_mem()).unwrap();

    let moved = quarantine(&l).await.unwrap();
    assert!(moved.starts_with(l.vm_dir()), "{moved:?}");
    assert!(moved
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("snapshot.quarantine-"));
    assert!(!has_snapshot(&l) && !l.snapshot_dir().exists());
    assert_eq!(std::fs::read(moved.join("mem")).unwrap(), mem);
    assert!(l.workspace().exists(), "the volume is untouched");

    // An older quarantine of another second goes when a new one is made.
    let older = l.vm_dir().join("snapshot.quarantine-1");
    std::fs::create_dir(&older).unwrap();
    hibernated(&l, true);
    let moved = quarantine(&l).await.unwrap();
    assert!(moved.join("mem").exists());
    assert!(!has_snapshot(&l));
    assert!(!older.exists(), "one quarantine per VM");
    let count = std::fs::read_dir(l.vm_dir())
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("snapshot.quarantine-")
        })
        .count();
    assert_eq!(count, 1);

    let d = crate::driver::firecracker::ImageDriver::open(env.cfg.clone())
        .await
        .unwrap();
    crate::driver::VmDriver::destroy(&d, &crate::driver::firecracker::tests::spec(ID))
        .await
        .unwrap();
    assert!(!moved.exists() && !l.vm_dir().exists());
}
