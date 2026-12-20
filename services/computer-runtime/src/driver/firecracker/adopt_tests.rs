use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::net::UnixStream;
use tokio::task::JoinHandle;

use super::super::api::ApiClient;
use super::super::archive::{self, tests::env, tests::hibernated};
use super::super::ident::{tests::fake_proc, Owner};
use super::super::layout::VmLayout;
use super::super::ops::tests::{as_root, writable};
use super::super::process::{self, tests::vmm_like, Vmm};
use super::super::tests::{driver, layout, serve, serve_running, spec, ID};
use super::super::{config, vsock, ImageDriver};
use crate::driver::relay_tls::tests as tls;
use crate::driver::{Observe, VmDriver, VmmState};

#[tokio::test]
async fn startup_adopts_a_vmm_whose_api_answers() {
    let env = env();
    let l = layout(&env);
    std::fs::create_dir_all(l.run_dir()).unwrap();
    let server = serve(&l.api_socket(), |_| (200, r#"{"state":"Paused"}"#));
    let (mut child, _stdin) = vmm_like(&l);
    std::fs::write(l.pidfile(), format!("{}\n", child.id())).unwrap();

    let d = driver(&env).await;
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::Paused);
    server.abort();

    let reaper = tokio::task::spawn_blocking(move || child.wait().unwrap());
    d.stop(&spec(ID)).await.unwrap();
    assert_eq!(reaper.await.unwrap().signal(), Some(libc::SIGKILL));
    assert!(!l.pidfile().exists());
}

#[tokio::test]
async fn startup_kills_a_vmm_whose_api_is_gone_but_spares_recycled_pids() {
    let env = env();
    let l = layout(&env);
    std::fs::create_dir_all(l.run_dir()).unwrap();
    let (mut vmm, _stdin) = vmm_like(&l);
    std::fs::write(l.pidfile(), format!("{}\n", vmm.id())).unwrap();
    let reaper = tokio::task::spawn_blocking(move || vmm.wait().unwrap());
    let d = driver(&env).await;
    assert_eq!(reaper.await.unwrap().signal(), Some(libc::SIGKILL));
    assert!(!l.pidfile().exists());
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::None);

    let mut other = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    std::fs::write(l.pidfile(), format!("{}\n", other.id())).unwrap();
    let d = driver(&env).await;
    assert!(process::alive(other.id()), "not a vmm: must not be killed");
    assert!(!l.pidfile().exists());
    assert!(!d.has_vmm(&spec(ID)).await.unwrap());
    for err in [d.resume(&spec(ID)).await, d.hibernate(&spec(ID)).await] {
        assert!(err.unwrap_err().message().contains("has no vmm"));
    }
    assert!(process::alive(other.id()), "not a vmm: must not be killed");

    let o = VmLayout::new(&env.cfg, "01J9ZK3Q4R5S6T7V8W9XYZABCE").unwrap();
    let (mut foreign, _foreign_stdin) = vmm_like(&o);
    std::fs::write(l.pidfile(), format!("{}\n", foreign.id())).unwrap();
    driver(&env).await;
    let running = foreign.try_wait().unwrap().is_none();
    assert!(running, "another vm's vmm must not be killed");
    other.kill().unwrap();
    other.wait().unwrap();
    foreign.kill().unwrap();
    foreign.wait().unwrap();
}

#[tokio::test]
async fn a_pid_that_is_not_this_vms_vmm_is_never_adopted_or_signalled() {
    let env = env();
    let mut cfg = env.cfg.clone();
    cfg.jailer = Some(config::Jailer {
        bin: PathBuf::from("/bin/false"),
        uid: 1,
        gid: 1,
    });
    let l = VmLayout::new(&cfg, ID).unwrap();
    std::fs::create_dir_all(l.run_dir()).unwrap();
    let root = std::fs::canonicalize(l.root()).unwrap();
    let proc = env.cfg.image_dir.with_file_name("proc");
    let mut other = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    let pid = other.id();
    let open = || ImageDriver::open_in(cfg.clone(), proc.clone());

    let elsewhere = VmLayout::new(&cfg, "01J9ZK3Q4R5S6T7V8W9XYZABCE").unwrap();
    std::fs::create_dir_all(elsewhere.root()).unwrap();
    for other_root in [Path::new("/"), elsewhere.root()] {
        fake_proc(&proc, pid, other_root, 7);
        for answering in [true, false] {
            let server = answering.then(|| serve_running(&l.api_socket()));
            std::fs::write(l.pidfile(), format!("{pid}\n")).unwrap();
            let d = open().await.unwrap();
            assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::None);
            let running = other.try_wait().unwrap().is_none();
            assert!(running, "{other_root:?} answering={answering}: signalled");
            assert!(!l.pidfile().exists() && !l.api_socket().exists());
            if let Some(server) = server {
                server.abort();
            }
        }
    }

    let alias = proc.with_file_name("alias");
    std::os::unix::fs::symlink(&root, &alias).unwrap();
    fake_proc(&proc, pid, &alias, 7);
    let server = serve_running(&l.api_socket());
    std::fs::write(l.pidfile(), format!("{pid}\n")).unwrap();
    let d = open().await.unwrap();
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::Running);
    fake_proc(&proc, pid, &alias, 8);
    d.stop(&spec(ID)).await.unwrap();
    assert!(
        other.try_wait().unwrap().is_none(),
        "a reused pid was signalled"
    );
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::None);
    server.abort();
    other.kill().unwrap();
    other.wait().unwrap();
}

#[tokio::test]
async fn startup_kills_a_paused_vmm_whose_snapshot_is_still_restorable() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    std::fs::create_dir_all(l.run_dir()).unwrap();
    let server = serve(&l.api_socket(), |_| (200, r#"{"state":"Paused"}"#));
    let (mut child, _stdin) = vmm_like(&l);
    std::fs::write(l.pidfile(), format!("{}\n", child.id())).unwrap();
    let reaper = tokio::task::spawn_blocking(move || child.wait().unwrap());

    let d = driver(&env).await;
    let seen = d.observe(&spec(ID)).await.unwrap();
    assert_eq!((seen.vmm, seen.snapshot), (VmmState::None, true));
    assert!(archive::has_snapshot(&l) && !l.pidfile().exists());
    let killed = tokio::time::timeout(std::time::Duration::from_secs(10), reaper).await;
    assert_eq!(killed.unwrap().unwrap().signal(), Some(libc::SIGKILL));
    server.abort();
}

#[tokio::test]
async fn an_unidentifiable_pid_is_left_alone_and_blocks_the_vm() {
    let env = env();
    let mut cfg = env.cfg.clone();
    cfg.jailer = Some(config::Jailer {
        bin: PathBuf::from("/bin/false"),
        uid: 1,
        gid: 1,
    });
    let l = VmLayout::new(&cfg, ID).unwrap();
    hibernated(&l, true);
    std::fs::create_dir_all(l.run_dir()).unwrap();
    let proc = env.cfg.image_dir.with_file_name("proc");
    let mut other = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    let pid = other.id();
    fake_proc(&proc, pid, Path::new("/"), 7);
    let root = proc.join(pid.to_string()).join("root");
    std::fs::remove_file(&root).unwrap();
    std::os::unix::fs::symlink(&root, &root).unwrap();
    let server = serve_running(&l.api_socket());
    std::fs::write(l.pidfile(), format!("{pid}\n")).unwrap();

    let d = ImageDriver::open_in(cfg.clone(), proc.clone())
        .await
        .unwrap();
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::Running);
    for (op, err) in [
        ("start", d.start(&spec(ID)).await),
        ("stop", d.stop(&spec(ID)).await),
        ("hibernate", d.hibernate(&spec(ID)).await),
        ("archive", d.archive(&spec(ID)).await),
    ] {
        let err = err.expect_err(op);
        assert!(
            err.message().contains("cannot be identified"),
            "{op}: {err}"
        );
    }
    assert!(other.try_wait().unwrap().is_none(), "signalled");
    assert!(
        l.pidfile().exists() && l.api_socket().exists(),
        "cleaned up"
    );
    assert!(l.workspace().exists() && archive::has_snapshot(&l));
    assert!(!archive::archived(&cfg, &l).unwrap(), "archived");
    server.abort();
    other.kill().unwrap();
    other.wait().unwrap();
}

fn unregistered(
    l: &VmLayout,
) -> (
    std::process::Child,
    std::process::ChildStdin,
    JoinHandle<()>,
) {
    std::fs::create_dir_all(l.run_dir()).unwrap();
    let server = serve_running(&l.api_socket());
    let (child, stdin) = vmm_like(l);
    std::fs::write(l.pidfile(), format!("{}\n", child.id())).unwrap();
    (child, stdin, server)
}

async fn assert_reaped(mut child: std::process::Child) {
    let reaper = tokio::task::spawn_blocking(move || child.wait().unwrap());
    let status = tokio::time::timeout(Duration::from_secs(10), reaper).await;
    let status = status.expect("the vmm was not killed").unwrap();
    assert_eq!(status.signal(), Some(libc::SIGKILL));
}

#[tokio::test]
async fn adoption_binds_the_relays_and_a_bind_failure_keeps_the_vmm() {
    for bindable in [true, false] {
        if !bindable && as_root("adoption_binds_the_relays_and_a_bind_failure_keeps_the_vmm") {
            return;
        }
        let env = env();
        let mut cfg = env.cfg.clone();
        cfg.relays.egress_proxy = Some(tls::target("127.0.0.1:9"));
        let l = layout(&env);
        let (mut child, _stdin, server) = unregistered(&l);
        if !bindable {
            std::fs::set_permissions(l.run_dir(), PermissionsExt::from_mode(0o555)).unwrap();
        }

        let d = ImageDriver::open(cfg).await.unwrap();
        assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::Running);
        assert!(
            child.try_wait().unwrap().is_none(),
            "bindable={bindable}: killed"
        );
        let relayed = d.registry().get(ID).map(|r| r.vmm.relays().len());
        assert_eq!(relayed, Some(usize::from(bindable)), "bindable={bindable}");
        let path = l.relay_socket(vsock::EGRESS_PROXY_PORT);
        if bindable {
            UnixStream::connect(&path).await.expect("the relay listens");
        } else {
            assert!(!path.exists());
        }
        writable(&l.run_dir());
        d.stop(&spec(ID)).await.unwrap();
        assert_reaped(child).await;
        assert!(
            l.sockets().iter().all(|s| !s.exists()),
            "bindable={bindable}"
        );
        server.abort();
    }
}

#[tokio::test]
async fn adopted_relays_attribute_the_vm_to_its_recorded_owner() {
    let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let env = env();
    let mut cfg = env.cfg.clone();
    cfg.relays.egress_proxy = Some(tls::target_of(&proxy));
    let l = layout(&env);
    let (child, _stdin, server) = unregistered(&l);
    std::fs::write(l.owner_file(), "user1").unwrap();

    let d = ImageDriver::open(cfg).await.unwrap();
    let path = l.relay_socket(vsock::EGRESS_PROXY_PORT);
    let _guest = UnixStream::connect(&path).await.unwrap();
    let mut host = tls::accept_mtls(&proxy).await;
    let mut line = vec![0; format!("MAGNET-VM 2 {ID} user1\r\n").len()];
    tokio::io::AsyncReadExt::read_exact(&mut host, &mut line)
        .await
        .unwrap();
    assert_eq!(line, format!("MAGNET-VM 2 {ID} user1\r\n").as_bytes());
    d.stop(&spec(ID)).await.unwrap();
    assert_reaped(child).await;
    server.abort();
}

#[tokio::test]
async fn stop_kills_an_unregistered_vmm_of_its_own_before_releasing_it() {
    let env = env();
    let l = layout(&env);
    let d = driver(&env).await;
    let (child, _stdin, server) = unregistered(&l);

    d.stop(&spec(ID)).await.unwrap();
    assert_reaped(child).await;
    assert!(!l.pidfile().exists() && !l.api_socket().exists());
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::None);
    server.abort();
}

#[tokio::test]
async fn archive_refuses_an_unregistered_vmm_of_its_own() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, false);
    let d = driver(&env).await;
    let (mut child, _stdin, server) = unregistered(&l);

    let err = d.archive(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("running vmm"), "{err}");
    assert!(child.try_wait().unwrap().is_none(), "signalled");
    assert!(l.workspace().exists() && l.pidfile().exists());
    assert!(!archive::archived(&env.cfg, &l).unwrap(), "archived");
    d.stop(&spec(ID)).await.unwrap();
    assert_reaped(child).await;
    server.abort();
}

#[tokio::test]
async fn start_adopts_an_unregistered_vmm_of_its_own_instead_of_booting_another() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, false);
    let d = driver(&env).await;
    let (mut child, _stdin, server) = unregistered(&l);

    d.start(&spec(ID)).await.unwrap();
    assert!(child.try_wait().unwrap().is_none(), "signalled");
    let pid = std::fs::read_to_string(l.pidfile()).unwrap();
    assert_eq!(pid.trim(), child.id().to_string(), "another vmm launched");
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::Running);
    d.stop(&spec(ID)).await.unwrap();
    assert_reaped(child).await;
    server.abort();
}

#[tokio::test(start_paused = true)]
async fn a_dropped_operation_leaves_its_vmm_to_the_next_reconcile() {
    let env = env();
    let l = layout(&env);
    std::fs::create_dir_all(l.run_dir()).unwrap();
    let proc = env.cfg.image_dir.with_file_name("proc");
    let d = ImageDriver::open_in(env.cfg.clone(), proc.clone())
        .await
        .unwrap();
    let mut vmm = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    let pid = vmm.id();
    fake_proc(&proc, pid, Path::new("/"), 7);
    let args = format!("firecracker\0--api-sock\0{}\0", l.api_socket().display());
    std::fs::write(proc.join(pid.to_string()).join("cmdline"), args).unwrap();
    let owner = Owner::of(&proc, pid, &l).unwrap().expect("this vm's vmm");
    let api = ApiClient::new(l.api_socket(), Duration::from_secs(1));
    d.put(ID, Box::new(Vmm::adopted(owner, api)), VmmState::Running);
    std::fs::write(l.pidfile(), format!("{pid}\n")).unwrap();
    let silent = tokio::net::UnixListener::bind(l.api_socket()).unwrap();

    tokio::time::timeout(Duration::ZERO, d.pause(&spec(ID)))
        .await
        .expect_err("a silent vmm cannot answer");
    let kept = || l.pidfile().exists() && l.api_socket().exists();
    assert!(kept(), "released while the vmm may still run");
    drop(silent);
    let err = d.start(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("still alive"), "{err}");
    let named = std::fs::read_to_string(l.pidfile()).unwrap();
    assert_eq!(named.trim(), pid.to_string(), "another vmm launched");
    assert!(kept(), "released while the vmm may still run");

    std::fs::remove_dir_all(proc.join(pid.to_string())).unwrap();
    d.stop(&spec(ID)).await.unwrap();
    assert!(!l.pidfile().exists() && !l.api_socket().exists());
    assert_eq!(vmm.wait().unwrap().signal(), Some(libc::SIGKILL));
}
