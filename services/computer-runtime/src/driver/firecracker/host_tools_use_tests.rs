//! The driver reaches the host programs only through its `HostTools`: each caller of the seam is
//! run over the recording fake, which proves what it asks for, in what order and what it does with
//! the answer (nothing here runs `cp`, `mkfs.ext4`, `e2fsck` or `resize2fs`).

use std::path::PathBuf;
use std::sync::Arc;

use super::archive::tests::{env, hibernated};
use super::archive::{archive, complete, fetch};
use super::grow::{grow_volume, GROW_TIMEOUT};
use super::ops::tests::image;
use super::tests::{layout, spec, ID};
use super::*;
use crate::driver::host_tools::fake::{Call, Check, FakeHostTools};
use crate::driver::launcher::seam_tests::Recorder;
use crate::driver::launcher::OpGuard;
use crate::driver::DriverErrorKind;

const GIB: u64 = 1 << 30;

fn guard(layout: &VmLayout) -> OpGuard {
    super::launcher::test_guard(layout)
}

/// The paths of the calls of one kind, in order.
fn copies(calls: &[Call]) -> Vec<(PathBuf, PathBuf)> {
    calls
        .iter()
        .filter_map(|c| match c {
            Call::CopySparse(from, to) => Some((from.clone(), to.clone())),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn a_cold_boot_builds_every_disk_through_the_tools() {
    let env = env();
    let l = layout(&env);
    image(&env);
    let mut cfg = env.cfg.clone();
    cfg.workspace_gib = 1;
    cfg.shared_gib = 1;
    let fake = Arc::new(FakeHostTools::default());
    let launcher = Arc::new(Recorder::new(false));
    let d = FirecrackerDriver::with_parts(cfg, launcher, fake.clone())
        .await
        .unwrap();
    let mut g = guard(&l);

    // The recorder starts no hypervisor, so the boot ends at the spawn, after every disk step.
    let err = d.boot(&mut g, &l, &spec(ID), None).await.unwrap_err();
    assert!(err.message().contains("no hypervisor"), "{err}");
    g.disarm();

    let calls = fake.calls();
    assert!(
        calls.contains(&Call::MakeExt4(l.root().join("workspace.ext4.tmp"), None)),
        "{calls:?}"
    );
    assert!(
        calls.contains(&Call::MakeExt4(
            l.shared_disk().with_extension("ext4.tmp"),
            Some("magnet-shared".into())
        )),
        "{calls:?}"
    );
    assert!(
        calls.contains(&Call::MakeExt4FromDir(
            l.config_drive().with_extension("ext4.tmp"),
            l.config_staging()
        )),
        "{calls:?}"
    );
    let copied: Vec<PathBuf> = copies(&calls).into_iter().map(|(_, to)| to).collect();
    assert_eq!(copied, [l.kernel(), l.rootfs()], "{calls:?}");
    assert!(l.workspace().exists() && l.shared_disk().exists() && l.config_drive().exists());
}

#[tokio::test]
async fn the_root_disk_is_kept_only_when_the_check_passes_and_copied_fresh_otherwise() {
    let cases = [
        ("clean", Check::Exit(0), false),
        ("repaired", Check::Exit(1), false),
        ("repaired, reboot advised", Check::Exit(3), false),
        ("errors left", Check::Exit(4), true),
        ("check failed", Check::Exit(8), true),
        ("killed by a signal", Check::Killed, true),
        ("tool missing", Check::CannotRun, true),
    ];
    for (case, check, fresh) in cases {
        let env = env();
        let l = layout(&env);
        std::fs::create_dir_all(l.root()).unwrap();
        let src = l.root().join("image.ext4");
        std::fs::write(&src, b"image").unwrap();
        std::fs::write(l.rootfs(), b"guest wrote this").unwrap();
        std::fs::write(l.rootfs_image(), "d1").unwrap();
        let fake = FakeHostTools::with_checks([check]);

        rootfs::prepare(&fake, &l, &src, Some("d1"), false)
            .await
            .unwrap();

        let calls = fake.calls();
        assert_eq!(calls[0], Call::CheckExt4(l.rootfs()), "{case}");
        let kept = std::fs::read(l.rootfs()).unwrap() == b"guest wrote this";
        assert_eq!(kept, !fresh, "{case}: {calls:?}");
        assert_eq!(
            copies(&calls),
            if fresh {
                vec![(src, l.rootfs())]
            } else {
                vec![]
            },
            "{case}"
        );
    }
}

#[tokio::test]
async fn a_grow_checks_then_resizes_and_stops_at_a_failed_check() {
    let dir = tempfile::tempdir().unwrap();
    let vol = dir.path().join("workspace.ext4");
    std::fs::write(&vol, vec![0u8; 8192]).unwrap();

    let fake = FakeHostTools::default();
    grow_volume(&fake, &vol, GIB, GROW_TIMEOUT).await.unwrap();
    assert_eq!(
        fake.calls(),
        [Call::CheckExt4(vol.clone()), Call::GrowExt4(vol.clone())]
    );
    assert_eq!(std::fs::metadata(&vol).unwrap().len(), GIB, "extended");

    // Nothing to do at the size it has: no tool runs.
    let idle = FakeHostTools::default();
    grow_volume(&idle, &vol, GIB, GROW_TIMEOUT).await.unwrap();
    assert_eq!(idle.calls(), []);

    // A check that leaves errors stops the grow before the file or filesystem changes.
    let small = dir.path().join("small.ext4");
    std::fs::write(&small, vec![0u8; 8192]).unwrap();
    let failing = FakeHostTools::with_checks([Check::Exit(4)]);
    let e = grow_volume(&failing, &small, GIB, GROW_TIMEOUT)
        .await
        .unwrap_err();
    assert_eq!(e.kind(), DriverErrorKind::WorkspaceGrowFailed);
    assert_eq!(failing.calls(), [Call::CheckExt4(small.clone())]);
    assert_eq!(
        std::fs::metadata(&small).unwrap().len(),
        8192,
        "not extended"
    );

    // A resize that fails is a failed grow too.
    let broken = FakeHostTools::default();
    broken.fail("grow");
    let e = grow_volume(&broken, &small, GIB, GROW_TIMEOUT)
        .await
        .unwrap_err();
    assert_eq!(e.kind(), DriverErrorKind::WorkspaceGrowFailed);
}

/// What `e2fsck` prints can name files inside the guest disk; the error is logged, so it must not.
const GUEST_FILES: &str = "/home/user/secret-plans.txt has issues\n/etc/shadow-copy: bad inode\n";

#[tokio::test]
async fn a_failed_check_reports_its_status_and_line_count_but_no_file_names() {
    let dir = tempfile::tempdir().unwrap();
    let vol = dir.path().join("workspace.ext4");
    std::fs::write(&vol, vec![0u8; 8192]).unwrap();

    let fake = FakeHostTools::with_checks([Check::ExitPrinting(4, GUEST_FILES)]);
    let why = grow::fsck(&fake, &vol).await.unwrap_err();
    assert_eq!(why, "e2fsck: exit status: 4, 2 lines of output");

    // The same through a grow, whose error is what reaches the log.
    let fake = FakeHostTools::with_checks([Check::ExitPrinting(4, GUEST_FILES)]);
    let e = grow_volume(&fake, &vol, GIB, GROW_TIMEOUT)
        .await
        .unwrap_err();
    assert_eq!(e.kind(), DriverErrorKind::WorkspaceGrowFailed);
    let message = format!("{e:?} {e}");
    for leaked in ["secret-plans", "shadow-copy", "bad inode"] {
        assert!(!message.contains(leaked), "{leaked} in {message}");
    }
    assert!(message.contains("exit status: 4"), "{message}");
}

#[tokio::test]
async fn a_shared_disk_that_fails_its_check_is_replaced_by_a_labelled_one() {
    let env = env();
    let l = layout(&env);
    std::fs::create_dir_all(l.root()).unwrap();
    std::fs::write(l.shared_disk(), b"old disk").unwrap();
    let fake = FakeHostTools::with_checks([Check::Exit(4)]);
    let mut g = guard(&l);

    shared_disk::prepare(&fake, &env.cfg, &l, &mut g)
        .await
        .unwrap();
    g.disarm();

    let tmp = l.shared_disk().with_extension("ext4.tmp");
    let calls = fake.calls();
    assert_eq!(calls[0], Call::CheckExt4(l.shared_disk()), "{calls:?}");
    assert_eq!(
        calls[1],
        Call::MakeExt4(tmp, Some(shared_disk::LABEL.into())),
        "{calls:?}"
    );
    let corrupt = l.shared_disk().with_extension("ext4.corrupt");
    assert_eq!(std::fs::read(corrupt).unwrap(), b"old disk");
    assert!(l.shared_disk().exists());
}

#[tokio::test]
async fn a_shared_disk_whose_check_cannot_run_is_kept() {
    let env = env();
    let l = layout(&env);
    std::fs::create_dir_all(l.root()).unwrap();
    std::fs::write(l.shared_disk(), b"disk").unwrap();
    let mut cfg = env.cfg.clone();
    cfg.shared_gib = 1;
    for check in [Check::Killed, Check::CannotRun] {
        let fake = FakeHostTools::with_checks([check]);
        let mut g = guard(&l);
        shared_disk::prepare(&fake, &cfg, &l, &mut g).await.unwrap();
        g.disarm();
        // The (fake) grow only extends the file; its start is still the kept disk.
        let mut head = [0u8; 4];
        let mut disk = std::fs::File::open(l.shared_disk()).unwrap();
        std::io::Read::read_exact(&mut disk, &mut head).unwrap();
        assert_eq!(&head, b"disk", "{check:?}");
        assert!(!fake.calls().iter().any(|c| matches!(c, Call::MakeExt4(..))));
    }
}

#[tokio::test]
async fn archiving_and_fetching_copy_through_the_tools() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    let fake = FakeHostTools::default();
    let mut g = guard(&l);

    archive(&fake, &env.cfg, &l, &mut g).await.unwrap();
    g.disarm();
    let archived = copies(&fake.calls());
    assert!(archived.len() >= 4, "{archived:?}");
    assert!(archived.iter().all(|(from, _)| from.starts_with(l.root())));

    let manifest = complete(&env.cfg, ID).unwrap().unwrap();
    let fetching = FakeHostTools::default();
    let mut g = guard(&l);
    fetch(&fetching, &env.cfg, &l, &manifest, true, &mut g)
        .await
        .unwrap();
    g.disarm();
    let fetched = copies(&fetching.calls());
    assert_eq!(fetched.len(), archived.len(), "{fetched:?}");
    assert!(fetched.iter().all(|(_, to)| to.starts_with(l.root())));
    assert!(l.workspace().exists() && l.snapshot_vmstate().exists());
}
