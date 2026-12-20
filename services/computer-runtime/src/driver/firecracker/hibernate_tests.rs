use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use tokio::task::JoinHandle;

use super::super::archive::{self, tests::env, tests::hibernated};
use super::super::ident::tests::fake_proc;
use super::super::layout::VmLayout;
use super::super::process::tests::vmm_like;
use super::super::tests::{driver, layout, register_stand_in, running, serve_seen, spec, Seen, ID};
use super::super::{process, ImageDriver};
use super::tests::{as_root, guest_ran, image, pid_of, stand_in_cfg, writable};
use crate::driver::{Observe, VmDriver, VmmState};

fn serve_snapshot(
    socket: &Path,
    l: &VmLayout,
    fault: impl Fn(&Path) + Send + 'static,
) -> (JoinHandle<()>, Seen) {
    let tmp = |p: PathBuf| p.with_extension("tmp");
    let (vmstate, mem) = (tmp(l.snapshot_vmstate()), tmp(l.snapshot_mem()));
    let dir = l.snapshot_dir();
    let drive = l.api_path(&l.config_drive()).unwrap();
    let state = format!("vmstate 2 {}", drive.display());
    let first = AtomicBool::new(true);
    serve_seen(socket, move |line| {
        if line.starts_with("PUT /snapshot/create") && first.swap(false, Ordering::SeqCst) {
            std::fs::write(&vmstate, &state).unwrap();
            std::fs::write(&mem, b"memory 2").unwrap();
            fault(&dir);
        }
        running(line)
    })
}

fn unreadable(dir: &Path) {
    std::fs::set_permissions(dir, PermissionsExt::from_mode(0o300)).unwrap();
}

fn vmstate_in_the_way(dir: &Path) {
    std::fs::create_dir_all(dir.join("vmstate").join("in-the-way")).unwrap();
    unreadable(dir);
}

#[tokio::test]
async fn a_failure_after_the_snapshot_is_complete_kills_the_vmm_and_keeps_the_snapshot() {
    if as_root("a_failure_after_the_snapshot_is_complete_kills_the_vmm_and_keeps_the_snapshot") {
        return;
    }
    let env = env();
    let d = driver(&env).await;
    let l = layout(&env);
    hibernated(&l, false);
    let pid = register_stand_in(&d, &l, VmmState::Running);
    let (server, _) = serve_snapshot(&l.api_socket(), &l, unreadable);

    let err = d.hibernate(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("snapshot"), "{err}");
    assert!(
        !process::alive(pid),
        "the vmm stayed beside a complete snapshot"
    );
    let seen = d.observe(&spec(ID)).await.unwrap();
    assert_eq!((seen.vmm, seen.snapshot), (VmmState::None, true));
    assert_eq!(std::fs::read(l.snapshot_mem()).unwrap(), b"memory 2");
    let state = std::fs::read(l.snapshot_vmstate()).unwrap();
    assert!(state.starts_with(b"vmstate 2 "), "{state:?}");
    let err = d.hibernate(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("snapshot"), "{err}");
    writable(&l.snapshot_dir());
    d.hibernate(&spec(ID)).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn a_partial_snapshot_that_cannot_be_removed_kills_the_vmm() {
    if as_root("a_partial_snapshot_that_cannot_be_removed_kills_the_vmm") {
        return;
    }
    let env = env();
    let d = driver(&env).await;
    let l = layout(&env);
    hibernated(&l, false);
    let pid = register_stand_in(&d, &l, VmmState::Running);
    let (server, _) = serve_snapshot(&l.api_socket(), &l, vmstate_in_the_way);

    let err = d.hibernate(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("vmstate"), "{err}");
    assert!(
        !process::alive(pid),
        "the vmm stayed beside a partial snapshot"
    );
    let seen = d.observe(&spec(ID)).await.unwrap();
    assert_eq!((seen.vmm, seen.snapshot), (VmmState::None, false));
    assert!(!archive::has_snapshot(&l));
    let err = d.hibernate(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("has no vmm"), "{err}");
    writable(&l.snapshot_dir());
    server.abort();
}

#[tokio::test]
async fn a_failed_hibernate_never_leaves_a_stale_snapshot_to_restore() {
    if as_root("a_failed_hibernate_never_leaves_a_stale_snapshot_to_restore") {
        return;
    }
    let env = env();
    let l = layout(&env);
    hibernated(&l, false);
    image(&env);
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let (server, seen) = serve_snapshot(&api, &l, unreadable);
    let cfg = stand_in_cfg(&env, &api, "");
    let d = ImageDriver::open(cfg.clone()).await.unwrap();
    d.start(&spec(ID)).await.unwrap();
    let pid = pid_of(&l);
    seen.lock().unwrap().clear();

    d.hibernate(&spec(ID)).await.unwrap_err();
    writable(&l.snapshot_dir());
    let woken = d.resume(&spec(ID)).await;
    assert!(
        !(guest_ran(&seen) && archive::has_snapshot(&l)),
        "{woken:?}: a guest ran beside a restorable snapshot"
    );
    assert!(woken.is_err() && !process::alive(pid), "{woken:?}");

    let d = ImageDriver::open(cfg).await.unwrap();
    d.hibernate(&spec(ID)).await.unwrap();
    d.restore(&spec(ID)).await.unwrap();
    assert!(guest_ran(&seen) && !archive::has_snapshot(&l));
    assert!(process::alive(pid_of(&l)));
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn hibernate_adopts_an_unregistered_vmm_of_its_own() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, false);
    let d = driver(&env).await;
    std::fs::create_dir_all(l.run_dir()).unwrap();
    let (server, _) = serve_snapshot(&l.api_socket(), &l, |_| {});
    let (mut child, _stdin) = vmm_like(&l);
    std::fs::write(l.pidfile(), format!("{}\n", child.id())).unwrap();
    let reaper = tokio::task::spawn_blocking(move || child.wait().unwrap());

    d.hibernate(&spec(ID)).await.unwrap();
    let killed = tokio::time::timeout(std::time::Duration::from_secs(10), reaper).await;
    assert!(killed.expect("the vmm was not killed").is_ok());
    let seen = d.observe(&spec(ID)).await.unwrap();
    assert_eq!((seen.vmm, seen.snapshot), (VmmState::None, true));
    assert!(!l.pidfile().exists());
    server.abort();
}

#[tokio::test(start_paused = true)]
async fn a_failed_kill_after_the_snapshot_keeps_the_pidfile() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, false);
    std::fs::create_dir_all(l.run_dir()).unwrap();
    let proc = env.cfg.image_dir.with_file_name("proc");
    let mut other = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    let pid = other.id();
    fake_proc(&proc, pid, Path::new("/"), 7);
    let cmdline = proc.join(pid.to_string()).join("cmdline");
    let args = format!("firecracker\0--api-sock\0{}\0", l.api_socket().display());
    std::fs::write(&cmdline, args).unwrap();
    let unidentifiable = move |_: &Path| {
        std::fs::remove_file(&cmdline).unwrap();
        std::os::unix::fs::symlink(&cmdline, &cmdline).unwrap();
    };
    let (server, _) = serve_snapshot(&l.api_socket(), &l, unidentifiable);
    std::fs::write(l.pidfile(), format!("{pid}\n")).unwrap();
    let d = ImageDriver::open_in(env.cfg.clone(), proc).await.unwrap();
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::Running);

    let err = d.hibernate(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("still alive"), "{err}");
    assert!(l.pidfile().exists() && l.api_socket().exists(), "released");
    assert!(archive::has_snapshot(&l));
    let err = d.start(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("cannot be identified"), "{err}");
    assert!(other.try_wait().unwrap().is_none(), "signalled");
    server.abort();
    other.kill().unwrap();
    other.wait().unwrap();
}
