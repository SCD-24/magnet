//! Tests of the operations that launch a VMM, with a stand-in `firecracker` script and a
//! stand-in API.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use tokio::net::UnixStream;

use super::super::archive::{self, tests::env, tests::hibernated, tests::Env};
use super::super::layout::{self as paths, VmLayout};
use super::super::process::tests::assert_killed;
use super::super::tests::{layout, running, serve_running, serve_seen, spec, Seen, FAULT, ID};
use super::super::{config, process, vsock, ImageDriver};
use crate::driver::{ColdBootReason, Observe, Restored, VmDriver, VmmState};
use crate::metrics::{global, Outcome, Phase, Series};

/// A config whose `firecracker` is a stand-in script of the same name (so the VM layout is
/// unchanged): it runs `then`, links the API socket it is given to `api` (served by the test, so
/// the driver sees no socket before `then` has run), and becomes `sleep 60`.
pub(crate) fn stand_in_cfg(env: &Env, api: &Path, then: &str) -> config::FirecrackerConfig {
    let bin = env.cfg.image_dir.with_file_name("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let script = bin.join("firecracker");
    let body = format!(
        "#!/bin/sh\n{then}\nln -s '{}' \"$2\"\nexec sleep 60\n",
        api.display()
    );
    std::fs::write(&script, body).unwrap();
    std::fs::set_permissions(&script, PermissionsExt::from_mode(0o755)).unwrap();
    let mut cfg = env.cfg.clone();
    cfg.firecracker_bin = script;
    cfg
}

/// Writes the `base-1` image the cold boots copy.
pub(crate) fn image(env: &Env) {
    let image = env.cfg.image_dir.join("base-1");
    std::fs::create_dir_all(&image).unwrap();
    std::fs::write(image.join("vmlinux"), b"kernel").unwrap();
    std::fs::write(image.join("rootfs.ext4"), b"rootfs").unwrap();
}

pub(crate) fn pid_of(l: &VmLayout) -> u32 {
    std::fs::read_to_string(l.pidfile())
        .unwrap()
        .trim()
        .parse()
        .unwrap()
}

/// A stand-in `then` that appends the stand-in's pid (kept across its `exec`) to `log`.
fn log_pid(log: &Path) -> String {
    format!("echo $$ >> '{}'", log.display())
}

/// The pid of the last VMM launched with [`log_pid`].
fn last_pid(log: &Path) -> u32 {
    let pids = std::fs::read_to_string(log).unwrap();
    pids.lines().last().unwrap().parse().unwrap()
}

/// Whether a guest ran: a snapshot loaded with `resume_vm`, or a resume.
pub(super) fn guest_ran(seen: &Seen) -> bool {
    seen.lock().unwrap().iter().any(|r| {
        (r.starts_with("PUT /snapshot/load") && r.contains(r#""resume_vm":true"#))
            || (r.starts_with("PATCH /vm") && r.contains("Resumed"))
    })
}

/// Whether the tests run as root, where a read-only directory blocks nothing: the test is then
/// skipped, with a message.
pub(crate) fn as_root(test: &str) -> bool {
    // SAFETY: geteuid(2) has no arguments and cannot fail.
    let root = unsafe { libc::geteuid() } == 0;
    if root {
        eprintln!("skipped {test}: as root, a read-only directory blocks nothing");
    }
    root
}

/// Gives `dir` back its write permission, if it still exists, so the tempdir can be removed.
pub(crate) fn writable(dir: &Path) {
    if dir.exists() {
        std::fs::set_permissions(dir, PermissionsExt::from_mode(0o755)).unwrap();
    }
}

/// A cold boot and a snapshot restore bind a relay for each port with a target and none for
/// the others; stop releases the relay sockets with the VM's other sockets and its pidfile.
#[tokio::test]
async fn boot_and_restore_bind_the_configured_relays_and_stop_releases_them() {
    for snapshot in [false, true] {
        let env = env();
        let l = layout(&env);
        hibernated(&l, snapshot);
        image(&env);
        let api = env.cfg.image_dir.with_file_name("api.sock");
        let server = serve_running(&api);
        let mut cfg = stand_in_cfg(&env, &api, "");
        cfg.relays.egress_proxy = Some(crate::driver::relay_tls::tests::target("127.0.0.1:9"));
        let d = ImageDriver::open(cfg).await.unwrap();

        if snapshot {
            d.restore(&spec(ID)).await.unwrap();
        } else {
            d.start(&spec(ID)).await.unwrap();
        }
        let egress = l.relay_socket(vsock::EGRESS_PROXY_PORT);
        UnixStream::connect(&egress).await.unwrap_or_else(|e| {
            panic!("snapshot={snapshot}: the egress relay does not listen: {e}")
        });
        for port in [vsock::SYNC_PORT, vsock::OBJECT_STORE_PORT] {
            assert!(
                !l.relay_socket(port).exists(),
                "snapshot={snapshot}: port {port} has a relay without a target"
            );
        }
        let pid = pid_of(&l);
        d.stop(&spec(ID)).await.unwrap();
        assert!(!process::alive(pid));
        let left: Vec<_> = l.sockets().into_iter().filter(|s| s.exists()).collect();
        assert!(
            left.is_empty(),
            "snapshot={snapshot}: sockets left: {left:?}"
        );
        assert!(!l.pidfile().exists());
        server.abort();
    }
}

/// Once the guest runs (snapshot loaded, or cold boot started), its VMM is registered before
/// any cleanup: a cleanup that fails then (here the archive discard, the archive directory
/// having turned read-only mid-call) is logged, and the call succeeds with its VMM alive and
/// registered. The loaded snapshot is consumed all the same.
#[tokio::test]
async fn a_cleanup_failure_after_the_guest_runs_keeps_the_vmm() {
    if as_root("a_cleanup_failure_after_the_guest_runs_keeps_the_vmm") {
        return;
    }
    for snapshot in [true, false] {
        let env = env();
        let l = layout(&env);
        hibernated(&l, snapshot);
        ImageDriver::open(env.cfg.clone())
            .await
            .unwrap()
            .archive(&spec(ID))
            .await
            .unwrap();
        image(&env);
        let api = env.cfg.image_dir.with_file_name("api.sock");
        let server = serve_running(&api);
        let cold = paths::archive_dir(&env.cfg, ID).unwrap();
        let cfg = stand_in_cfg(&env, &api, &format!("chmod 555 '{}'", cold.display()));
        let d = ImageDriver::open(cfg).await.unwrap();

        let fetched = Series::new(Phase::ArchiveFetch).outcome(Outcome::Ok);
        let count = || global().get(&fetched).map_or(0, |h| h.count);
        let before = count();
        d.restore_archived(&spec(ID)).await.unwrap();
        // The registry is process-wide and other tests fetch too: at least this one counted.
        assert!(count() > before, "the archive fetch was not timed");
        let pid = pid_of(&l);
        assert!(process::alive(pid), "snapshot={snapshot}");
        let seen = d.observe(&spec(ID)).await.unwrap();
        assert_eq!((seen.vmm, seen.snapshot), (VmmState::Running, false));
        assert!(cold.join(archive::MANIFEST).exists(), "the discard failed");

        d.stop(&spec(ID)).await.unwrap();
        assert!(!process::alive(pid));
        writable(&cold);
        server.abort();
    }
}

/// A restored snapshot is consumed before `restore` returns, even when deleting it then fails
/// (here its directory turned read-only): it is never observed, restored or archived again,
/// and the next hibernate and restore work over its leftover.
#[tokio::test]
async fn a_restored_snapshot_is_consumed_even_when_deleting_it_fails() {
    if as_root("a_restored_snapshot_is_consumed_even_when_deleting_it_fails") {
        return;
    }
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let server = serve_running(&api);
    let snapshot = l.snapshot_dir();
    let cfg = stand_in_cfg(&env, &api, &format!("chmod 555 '{}'", snapshot.display()));
    let d = ImageDriver::open(cfg).await.unwrap();

    d.restore(&spec(ID)).await.unwrap();
    let pid = pid_of(&l);
    assert!(process::alive(pid));
    let seen = d.observe(&spec(ID)).await.unwrap();
    assert_eq!((seen.vmm, seen.snapshot), (VmmState::Running, false));
    d.stop(&spec(ID)).await.unwrap();
    let err = d.restore(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("has no snapshot"), "{err}");

    d.archive(&spec(ID)).await.unwrap();
    let manifest = archive::complete(&env.cfg, ID).unwrap().unwrap();
    assert!(!manifest.has_snapshot, "a consumed snapshot was archived");
    writable(&l.snapshot_consumed());
    server.abort();
}

/// Without the cold-tier marker a VM with a local volume still starts and resets: only a boot
/// without one reads the archive directory.
#[tokio::test]
async fn a_vm_with_a_local_volume_boots_without_the_cold_tier() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    image(&env);
    std::fs::remove_file(env.cfg.archive_dir.join(archive::COLD_TIER_MARKER)).unwrap();
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let server = serve_running(&api);
    let d = ImageDriver::open(stand_in_cfg(&env, &api, ""))
        .await
        .unwrap();

    d.start(&spec(ID)).await.unwrap();
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::Running);
    d.reset(&spec(ID)).await.unwrap();
    let pid = pid_of(&l);
    assert!(process::alive(pid));
    assert!(!l.snapshot_dir().exists() && l.workspace().exists());
    d.stop(&spec(ID)).await.unwrap();
    assert!(!process::alive(pid));
    server.abort();
}

/// The re-review sequence: deleting a restored snapshot fails (its directory turned
/// read-only), the VM hibernates again, and the next restore either runs the guest with the new
/// snapshot consumed, or fails before any guest runs with the new snapshot still restorable.
/// Never does a snapshot stay restorable once a guest ran over the volume.
#[tokio::test]
async fn a_leftover_consumed_snapshot_never_leaves_a_stale_snapshot_behind_a_guest() {
    if as_root("a_leftover_consumed_snapshot_never_leaves_a_stale_snapshot_behind_a_guest") {
        return;
    }
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let tmp = |p: PathBuf| p.with_extension("tmp");
    // A snapshot that names the config drive, as Firecracker writes it: one the restore accepts.
    let drive = l.api_path(&l.config_drive()).unwrap().display().to_string();
    let (vmstate, mem) = (tmp(l.snapshot_vmstate()), tmp(l.snapshot_mem()));
    let (server, seen) = serve_seen(&api, move |line| {
        if line.starts_with("PUT /snapshot/create") {
            std::fs::write(&vmstate, format!("vmstate 2 {drive}")).unwrap();
            std::fs::write(&mem, b"memory 2").unwrap();
        }
        running(line)
    });
    let snapshot = l.snapshot_dir();
    let cfg = stand_in_cfg(&env, &api, &format!("chmod 555 '{}'", snapshot.display()));
    let d = ImageDriver::open(cfg).await.unwrap();
    d.restore(&spec(ID)).await.unwrap();
    assert!(l.snapshot_consumed().exists(), "the leftover is not there");
    d.hibernate(&spec(ID)).await.unwrap();
    assert!(archive::has_snapshot(&l));
    seen.lock().unwrap().clear();

    let restored = d.restore(&spec(ID)).await;
    let ran = guest_ran(&seen);
    assert!(
        !(ran && archive::has_snapshot(&l)),
        "{restored:?}: stale snapshot"
    );
    match restored {
        Ok(_) => assert!(ran && process::alive(pid_of(&l))),
        Err(e) => assert!(!ran && archive::has_snapshot(&l), "{e}"),
    }
    d.stop(&spec(ID)).await.unwrap();
    writable(&l.snapshot_consumed());
    writable(&l.snapshot_dir());
    server.abort();
}

/// Restoring loads the snapshot paused and consumes it before the guest runs. A failure in
/// between (here the rename, a directory being in the way) kills the paused VMM and keeps the
/// snapshot restorable; the retry resumes the guest only once the snapshot is consumed. Both
/// bring-up paths that load a snapshot: `restore` and `restore_archived`.
#[tokio::test]
async fn a_snapshot_is_consumed_before_the_restored_guest_resumes() {
    for archived in [false, true] {
        let env = env();
        let l = layout(&env);
        hibernated(&l, true);
        if archived {
            let d = ImageDriver::open(env.cfg.clone()).await.unwrap();
            d.archive(&spec(ID)).await.unwrap();
        }
        let api = env.cfg.image_dir.with_file_name("api.sock");
        let (consumed, snapshot) = (l.snapshot_consumed(), l.snapshot_dir());
        let in_the_way = AtomicBool::new(true);
        let (server, seen) = serve_seen(&api, move |line| {
            if line.starts_with("PUT /snapshot/load") && in_the_way.swap(false, Ordering::SeqCst) {
                std::fs::create_dir_all(consumed.join("in-the-way")).unwrap();
            }
            if line.starts_with("PATCH /vm") && snapshot.exists() {
                return (
                    400,
                    r#"{"fault_message":"resumed before the snapshot was consumed"}"#,
                );
            }
            running(line)
        });
        let pids = env.cfg.image_dir.with_file_name("pids");
        let d = ImageDriver::open(stand_in_cfg(&env, &api, &log_pid(&pids)))
            .await
            .unwrap();
        let d = &d;
        let wake = || async move {
            if archived {
                d.restore_archived(&spec(ID)).await
            } else {
                d.restore(&spec(ID)).await
            }
        };

        let err = wake().await.unwrap_err();
        assert!(err.message().contains("snapshot"), "{err}");
        assert_killed(last_pid(&pids)).await;
        assert!(
            archive::has_snapshot(&l),
            "archived={archived}: snapshot lost"
        );
        assert!(!guest_ran(&seen), "archived={archived}: the guest ran");
        let requests = seen.lock().unwrap().clone();
        assert!(requests.iter().any(|r| r.starts_with("PUT /snapshot/load")));

        std::fs::remove_dir_all(l.snapshot_consumed()).unwrap();
        seen.lock().unwrap().clear();
        wake().await.unwrap();
        assert!(process::alive(last_pid(&pids)));
        assert!(!archive::has_snapshot(&l) && !l.snapshot_consumed().exists());
        let requests = seen.lock().unwrap().clone();
        let load = requests
            .iter()
            .position(|r| r.starts_with("PUT /snapshot/load"));
        let resume = requests.iter().position(|r| r.starts_with("PATCH /vm"));
        assert!(load < resume, "{requests:?}");
        assert!(requests[load.unwrap()].contains(r#""resume_vm":false"#));
        assert!(requests[resume.unwrap()].contains("Resumed"));
        d.stop(&spec(ID)).await.unwrap();
        server.abort();
    }
}

/// A resume that fails after the snapshot was consumed kills the VMM: the guest never ran, the
/// volume is as hibernated, and only a cold boot is left. The restore cold-boots the same
/// volume itself (`AfterConsume`; `restore_fallback_tests` covers both paths in full).
#[tokio::test]
async fn a_failed_resume_kills_the_vmm_and_the_restore_boots_the_volume() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    image(&env);
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let server = serve_seen(&api, |line| {
        if line.starts_with("PATCH /vm") {
            (400, FAULT)
        } else {
            running(line)
        }
    })
    .0;
    let pids = env.cfg.image_dir.with_file_name("pids");
    let d = ImageDriver::open(stand_in_cfg(&env, &api, &log_pid(&pids)))
        .await
        .unwrap();
    let volume = std::fs::read(l.workspace()).unwrap();
    let first = {
        let restored = d.restore(&spec(ID)).await.unwrap();
        assert_eq!(restored, Restored::ColdBoot(ColdBootReason::AfterConsume));
        std::fs::read_to_string(&pids)
            .unwrap()
            .lines()
            .next()
            .unwrap()
            .parse()
            .unwrap()
    };
    assert_killed(first).await;
    assert!(process::alive(last_pid(&pids)));
    let seen = d.observe(&spec(ID)).await.unwrap();
    assert_eq!((seen.vmm, seen.snapshot), (VmmState::Running, false));
    assert_eq!(seen.volume_id.as_deref(), Some("VOL1"));
    assert_eq!(std::fs::read(l.workspace()).unwrap(), volume);
    // With the cold-booted VMM running a restore is a no-op; once it is stopped there is no
    // snapshot to restore.
    d.stop(&spec(ID)).await.unwrap();
    let err = d.restore(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("has no snapshot"), "{err}");
    server.abort();
}
