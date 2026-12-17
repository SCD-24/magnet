//! A restore whose snapshot is unusable comes up by a cold boot (the workspace volume kept); a
//! transient failure keeps the snapshot restorable. Stand-in `firecracker` and API, as in
//! `ops_tests`.

use std::path::Path;

use super::super::archive::{self, tests::env, tests::hibernated, tests::Env};
use super::super::layout::VmLayout;
use super::super::ops::tests::{image, pid_of, stand_in_cfg};
use super::super::process::tests::assert_killed;
use super::super::tests::{layout, running, serve_seen, spec, Seen, FAULT, ID};
use super::super::{process, ImageDriver};
use crate::driver::{ColdBootReason, DriverErrorKind, Observe, Restored, VmDriver, VmmState};

/// A stand-in `then` that appends the stand-in's pid (kept across its `exec`) to `log`.
fn log_pid(log: &Path) -> String {
    format!("echo $ >> '{}'", log.display())
}

/// Every pid the stand-in logged, in launch order.
fn pids(log: &Path) -> Vec<u32> {
    std::fs::read_to_string(log)
        .unwrap()
        .lines()
        .map(|l| l.parse().unwrap())
        .collect()
}

fn count(seen: &Seen, prefix: &str) -> usize {
    seen.lock()
        .unwrap()
        .iter()
        .filter(|r| r.starts_with(prefix))
        .count()
}

/// A hibernated VM (a snapshot, archived when `archived`) on a driver whose stand-in API answers
/// `reply` to `PUT /snapshot/load` and `PATCH /vm` and `running` to the rest.
struct Case {
    env: Env,
    l: VmLayout,
    d: ImageDriver,
    seen: Seen,
    log: std::path::PathBuf,
    server: tokio::task::JoinHandle<()>,
}

async fn case(archived: bool, load: (u16, &'static str), resume: (u16, &'static str)) -> Case {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    image(&env);
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let (server, seen) = serve_seen(&api, move |line| {
        if line.starts_with("PUT /snapshot/load") {
            load
        } else if line.starts_with("PATCH /vm") && resume.0 != 204 {
            resume
        } else {
            running(line)
        }
    });
    let log = env.cfg.image_dir.with_file_name("pids");
    let d = ImageDriver::open(stand_in_cfg(&env, &api, &log_pid(&log)))
        .await
        .unwrap();
    if archived {
        d.archive(&spec(ID)).await.unwrap();
        assert!(!l.workspace().exists());
    }
    Case {
        env,
        l,
        d,
        seen,
        log,
        server,
    }
}

async fn wake(c: &Case, archived: bool) -> Result<Restored, crate::driver::DriverError> {
    if archived {
        c.d.restore_archived(&spec(ID)).await
    } else {
        c.d.restore(&spec(ID)).await
    }
}

/// Firecracker answering 4xx to `PUT /snapshot/load` rejects the snapshot: the restore, from the
/// local files and from cold storage, cold-boots with the volume kept. The VMM that rejected it
/// is dead before the next one launches, so only one ever runs, and the snapshot is gone.
#[tokio::test]
async fn a_snapshot_firecracker_rejects_cold_boots_and_keeps_the_volume() {
    for archived in [false, true] {
        let c = case(archived, (400, FAULT), (204, "")).await;
        let volume = std::fs::read(c.l.workspace().as_path()).ok();

        let restored = wake(&c, archived).await.unwrap();
        let at = format!("archived={archived}");
        assert_eq!(
            restored,
            Restored::ColdBoot(ColdBootReason::SnapshotRejected),
            "{at}"
        );
        let launched = pids(&c.log);
        assert_eq!(launched.len(), 2, "{at}: one VMM to load, one to boot");
        assert_killed(launched[0]).await;
        assert!(process::alive(launched[1]), "{at}");
        assert_eq!(pid_of(&c.l), launched[1], "{at}");
        assert_eq!(count(&c.seen, "PUT /snapshot/load"), 1, "{at}");
        assert_eq!(count(&c.seen, "PUT /drives/"), 4, "{at}: a cold boot");
        assert!(!archive::has_snapshot(&c.l) && !c.l.snapshot_consumed().exists());
        assert!(c.l.workspace().exists(), "{at}: the volume is kept");
        assert_eq!(std::fs::read_to_string(c.l.volume_id()).unwrap(), "VOL1");
        if let Some(volume) = volume {
            assert_eq!(std::fs::read(c.l.workspace()).unwrap(), volume, "{at}");
        }
        assert!(archive::complete(&c.env.cfg, ID).unwrap().is_none(), "{at}");
        let seen = c.d.observe(&spec(ID)).await.unwrap();
        assert_eq!(seen.vmm, VmmState::Running, "{at}");
        c.d.stop(&spec(ID)).await.unwrap();
        c.server.abort();
    }
}

/// A 5xx reply to the load says nothing about the snapshot: the restore fails, the VMM is dead
/// and the snapshot stays restorable. (A timeout and a socket error are plain failures too:
/// `api_tests`.)
#[tokio::test]
async fn a_load_that_fails_without_a_verdict_keeps_the_snapshot_restorable() {
    for archived in [false, true] {
        let c = case(archived, (500, FAULT), (204, "")).await;
        let at = format!("archived={archived}");
        let err = wake(&c, archived).await.unwrap_err();
        assert_eq!(err.kind(), DriverErrorKind::Failed, "{at}: {err}");
        assert!(err.message().contains("/snapshot/load"), "{err}");
        let launched = pids(&c.log);
        assert_eq!(launched.len(), 1, "{at}");
        assert_killed(launched[0]).await;
        assert!(archive::has_snapshot(&c.l), "{at}: the snapshot is kept");
        assert_eq!(count(&c.seen, "PUT /drives/"), 0, "{at}: no cold boot");
        assert_eq!(
            c.d.observe(&spec(ID)).await.unwrap().vmm,
            VmmState::None,
            "{at}"
        );
        c.server.abort();
    }
}

/// A resume that fails once the snapshot was consumed leaves only a cold boot: the restore cold-boots
/// the same volume, as `AfterConsume`, and leaves no consumed snapshot.
#[tokio::test]
async fn a_failed_resume_after_consume_cold_boots() {
    for archived in [false, true] {
        let c = case(archived, (204, ""), (400, FAULT)).await;
        let at = format!("archived={archived}");
        let restored = wake(&c, archived).await.unwrap();
        assert_eq!(
            restored,
            Restored::ColdBoot(ColdBootReason::AfterConsume),
            "{at}"
        );
        let launched = pids(&c.log);
        assert_eq!(launched.len(), 2, "{at}");
        assert_killed(launched[0]).await;
        assert!(process::alive(launched[1]), "{at}");
        assert!(!archive::has_snapshot(&c.l) && !c.l.snapshot_consumed().exists());
        assert_eq!(std::fs::read_to_string(c.l.volume_id()).unwrap(), "VOL1");
        assert_eq!(count(&c.seen, "PUT /drives/"), 4, "{at}: a cold boot");
        assert_eq!(
            c.d.observe(&spec(ID)).await.unwrap().vmm,
            VmmState::Running,
            "{at}"
        );
        c.d.stop(&spec(ID)).await.unwrap();
        c.server.abort();
    }
}

/// A VMM that cannot be launched says nothing about the snapshot: the restore fails and the
/// snapshot stays restorable.
#[tokio::test]
async fn a_failed_launch_keeps_the_snapshot_restorable() {
    for archived in [false, true] {
        let mut c = case(archived, (204, ""), (204, "")).await;
        let mut cfg = c.env.cfg.clone();
        cfg.firecracker_bin = c.env.cfg.image_dir.with_file_name("no-such-firecracker");
        c.d = ImageDriver::open(cfg).await.unwrap();
        let at = format!("archived={archived}");
        let err = wake(&c, archived).await.unwrap_err();
        assert_eq!(err.kind(), DriverErrorKind::Failed, "{at}: {err}");
        assert!(archive::has_snapshot(&c.l), "{at}: the snapshot is kept");
        assert_eq!(count(&c.seen, "PUT /"), 0, "{at}");
        c.server.abort();
    }
}

/// Never created is not unusable: a VM with no snapshot is refused, not cold-booted.
#[tokio::test]
async fn a_missing_snapshot_is_refused_not_cold_booted() {
    let c = case(false, (204, ""), (204, "")).await;
    std::fs::remove_dir_all(c.l.snapshot_dir()).unwrap();
    let err = c.d.restore(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("has no snapshot"), "{err}");
    assert!(!c.log.exists(), "no VMM was launched");
    c.server.abort();
}
