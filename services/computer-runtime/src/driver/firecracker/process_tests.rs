//! Tests of `process.rs`: argv, leftovers, the API-socket wait, spawning with relays, `launch`
//! and `OpGuard` kills.

use std::os::unix::fs::MetadataExt;
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::sync::Arc;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, UnixListener, UnixStream};

use super::super::archive::tests::env;
use super::super::config::tests::{base_env, parse};
use super::super::ident::tests::fake_proc;
use super::super::ident::{self, Owner};
use super::super::launcher::FirecrackerLauncher;
use super::super::ops::tests::stand_in_cfg;
use super::super::tests::{layout, serve_running};
use super::super::vsock;
use super::*;
use crate::driver::launcher::OpGuard;
use crate::driver::relay_tls::tests as tls;

const ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";
/// A bound against a hang; every wait below ends on an event long before it.
const WAIT: Duration = Duration::from_secs(10);

/// A config rooted in `dir`; jailed with `ids` as uid/gid when given.
fn cfg_in(dir: &Path, ids: Option<(u32, u32)>, network: bool) -> FirecrackerConfig {
    let mut env = base_env();
    env.insert("FIRECRACKER_STATE_DIR", dir.display().to_string());
    env.insert("FIRECRACKER_NETWORK", network.to_string());
    if let Some((uid, gid)) = ids {
        env.insert("FIRECRACKER_JAILER_BIN", "/opt/fc/bin/jailer".into());
        env.insert("FIRECRACKER_JAILER_UID", uid.to_string());
        env.insert("FIRECRACKER_JAILER_GID", gid.to_string());
    }
    parse(&env).unwrap()
}

fn strings(argv: &[OsString]) -> Vec<String> {
    argv.iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect()
}

/// Spawns `sleep 60` through [`Vmm::spawn`] as a stand-in VMM owning `relays`.
fn stand_in(layout: &VmLayout, relays: Relays) -> Vmm {
    std::fs::create_dir_all(layout.run_dir()).unwrap();
    let argv: [OsString; 2] = ["sleep".into(), "60".into()];
    Vmm::spawn(&argv, &layout.log(), api(layout), relays).unwrap()
}

/// A `sleep 60` adopted as the jailed VMM of a VM under `dir` through the stand-in proc tree
/// `<dir>/proc`, which records start time 7: the process, that tree, the layout and the owner.
fn adopted_sleep(dir: &Path) -> (std::process::Child, PathBuf, VmLayout, Owner) {
    let cfg = cfg_in(&dir.join("state"), Some((1, 1)), false);
    let layout = VmLayout::new(&cfg, ID).unwrap();
    std::fs::create_dir_all(layout.run_dir()).unwrap();
    let proc = dir.join("proc");
    let other = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    let root = std::fs::canonicalize(layout.root()).unwrap();
    fake_proc(&proc, other.id(), &root, 7);
    let owner = Owner::of(&proc, other.id(), &layout)
        .unwrap()
        .expect("this vm's vmm");
    (other, proc, layout, owner)
}

fn api(layout: &VmLayout) -> ApiClient {
    ApiClient::new(layout.api_socket(), Duration::from_secs(1))
}

/// A process passing `layout`'s API socket to `--api-sock`, as its unjailed VMM does; it blocks
/// on the returned stdin until killed. Returns once it has said it runs: `spawn` returns while
/// the exec is still finishing, when `/proc/<pid>/cmdline` is still empty.
pub(crate) fn vmm_like(layout: &VmLayout) -> (std::process::Child, std::process::ChildStdin) {
    let mut child = std::process::Command::new("sh")
        .args(["-c", "echo up; read x", "sh", "--api-sock"])
        .arg(layout.api_socket())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let stdin = child.stdin.take().unwrap();
    let mut up = String::new();
    std::io::BufRead::read_line(
        &mut std::io::BufReader::new(child.stdout.take().unwrap()),
        &mut up,
    )
    .unwrap();
    assert_eq!(up, "up\n", "the stand-in vmm did not start");
    (child, stdin)
}

/// Reaps `pid` and asserts it died of SIGKILL. `ECHILD` means tokio's orphan reaper got there
/// first, which also proves it exited.
pub(crate) async fn assert_killed(pid: u32) {
    let pid = libc::pid_t::try_from(pid).unwrap();
    let reaped = tokio::task::spawn_blocking(move || {
        let mut status = 0;
        // SAFETY: waitpid(2) writes only to `status`, a live local.
        let r = unsafe { libc::waitpid(pid, &raw mut status, 0) };
        (r, status, std::io::Error::last_os_error())
    });
    let (r, status, err) = tokio::time::timeout(Duration::from_secs(10), reaped)
        .await
        .expect("the stand-in vmm was not killed")
        .unwrap();
    if r == pid {
        assert!(libc::WIFSIGNALED(status), "status {status}");
        assert_eq!(libc::WTERMSIG(status), libc::SIGKILL);
    } else {
        assert_eq!(err.raw_os_error(), Some(libc::ECHILD), "waitpid: {err}");
    }
    assert!(!alive(pid.unsigned_abs()), "pid {pid} still exists");
}

#[test]
fn unjailed_argv_runs_firecracker_on_the_host_socket() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = cfg_in(dir.path(), None, false);
    let layout = VmLayout::new(&cfg, ID).unwrap();
    let argv = strings(&firecracker_argv(&cfg, &layout).unwrap());
    let sock = layout.api_socket().display().to_string();
    assert_eq!(
        argv,
        ["/opt/fc/bin/firecracker", "--api-sock", sock.as_str()]
    );
}

#[test]
fn jailed_argv_execs_without_daemonizing_and_joins_the_netns() {
    let dir = tempfile::tempdir().unwrap();
    let state = dir.path().display().to_string();
    for network in [true, false] {
        let cfg = cfg_in(dir.path(), Some((1234, 1235)), network);
        let layout = VmLayout::new(&cfg, ID).unwrap();
        let argv = strings(&firecracker_argv(&cfg, &layout).unwrap());
        let mut want = vec![
            "/opt/fc/bin/jailer",
            "--id",
            ID,
            "--exec-file",
            "/opt/fc/bin/firecracker",
            "--uid",
            "1234",
            "--gid",
            "1235",
            "--chroot-base-dir",
            &state,
        ];
        let netns = format!("/var/run/netns/mgn-{}", ID.to_ascii_lowercase());
        if network {
            want.extend(["--netns", netns.as_str()]);
        }
        want.extend(["--", "--api-sock", "/run/api.sock"]);
        assert_eq!(argv, want, "network={network}");
        assert!(!argv
            .iter()
            .any(|a| a == "--daemonize" || a == "--new-pid-ns"));
    }
}

#[test]
fn prepare_clears_jailer_leftovers_and_keeps_the_volume() {
    let dir = tempfile::tempdir().unwrap();
    let meta = std::fs::metadata(dir.path()).unwrap();
    let cfg = cfg_in(dir.path(), Some((meta.uid(), meta.gid())), true);
    let layout = VmLayout::new(&cfg, ID).unwrap();
    std::fs::create_dir_all(layout.root().join("dev/net")).unwrap();
    std::fs::create_dir_all(layout.run_dir()).unwrap();
    let leftovers = [
        layout.root().join("dev/net/tun"),
        layout.root().join("firecracker"),
        layout.root().join("firecracker.pid"),
        layout.api_socket(),
        layout.pidfile(),
    ];
    for p in &leftovers {
        std::fs::write(p, b"x").unwrap();
    }
    std::fs::write(layout.workspace(), b"data").unwrap();
    prepare(&cfg, &layout).unwrap();
    assert!(!layout.root().join("dev").exists());
    assert!(leftovers.iter().all(|p| !p.exists()));
    assert!(layout.run_dir().is_dir());
    assert_eq!(std::fs::read(layout.workspace()).unwrap(), b"data");
    prepare(&cfg, &layout).unwrap();
}

#[tokio::test]
async fn the_wait_returns_once_the_socket_exists() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("api.sock");
    let listener = UnixListener::bind(&sock).unwrap();
    wait_for_api(&sock, None, API_SOCKET_WAIT).await.unwrap();
    drop(listener);
}

#[tokio::test(start_paused = true)]
async fn the_wait_is_bounded_and_ignores_plain_files() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("api.sock");
    std::fs::write(&sock, b"").unwrap();
    let err = wait_for_api(&sock, None, API_SOCKET_WAIT)
        .await
        .unwrap_err();
    assert!(err.message().contains("missing after"), "{err}");
}

#[tokio::test]
async fn the_wait_fails_fast_when_the_vmm_exits() {
    let dir = tempfile::tempdir().unwrap();
    let mut child = spawn(&["true".into()], &dir.path().join("log")).unwrap();
    let sock = dir.path().join("api.sock");
    let err = wait_for_api(&sock, Some(&mut child), Duration::from_secs(60))
        .await
        .unwrap_err();
    assert!(
        err.message().contains("exited before its api socket"),
        "{err}"
    );
}

/// A VMM spawns with the relays bound before it and owns them from the start.
#[tokio::test]
async fn a_vmm_spawns_owning_the_relays_bound_before_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = cfg_in(dir.path(), None, false);
    cfg.relays.egress_proxy = Some(tls::target("127.0.0.1:9"));
    let layout = VmLayout::new(&cfg, ID).unwrap();
    std::fs::create_dir_all(layout.run_dir()).unwrap();
    let vmm = stand_in(
        &layout,
        super::super::transport::bind(&cfg, &layout).unwrap(),
    );
    assert_eq!(vmm.relays().len(), 1);
    vmm.terminate(WAIT).await.unwrap();
}

/// The relays of a launched VMM stop with it: a guest connection is relayed while the VMM runs,
/// closed when the VMM is terminated, new ones are refused, and the socket file stays for the
/// driver to release.
#[tokio::test]
async fn the_relays_stop_with_the_vmm_and_the_socket_file_stays() {
    let env = env();
    let l = layout(&env);
    let path = l.relay_socket(vsock::EGRESS_PROXY_PORT);
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let server = serve_running(&api);
    let mut cfg = stand_in_cfg(&env, &api, "");
    cfg.relays.egress_proxy = Some(tls::target_of(&target));
    std::fs::create_dir_all(l.root()).unwrap();

    let launcher = Arc::new(
        FirecrackerLauncher::new(cfg, PathBuf::from(ident::PROC))
            .with_api_timeout(Duration::from_secs(1)),
    );
    let mut guard = OpGuard::new(l.clone(), launcher.clone());
    crate::driver::launcher::launch(&*launcher, &mut guard, &l)
        .await
        .unwrap();
    let vmm = guard.take_vmm().unwrap();
    guard.disarm();
    let mut guest = UnixStream::connect(&path).await.unwrap();
    let accepted = tokio::time::timeout(WAIT, tls::accept_mtls(&target)).await;
    let mut host = accepted.expect("not relayed to the target");
    let expected = format!("MAGNET-VM 1 {}\r\n", l.vm_id());
    let mut preamble = vec![0u8; expected.len()];
    let read = tokio::time::timeout(WAIT, host.read_exact(&mut preamble)).await;
    read.expect("no preamble").unwrap();
    assert_eq!(preamble, expected.as_bytes());
    guest.write_all(b"x").await.unwrap();
    let byte = tokio::time::timeout(WAIT, host.read_u8()).await;
    assert_eq!(byte.expect("not relayed").unwrap(), b'x');

    vmm.terminate(WAIT).await.unwrap();
    let mut rest = Vec::new();
    let eof = tokio::time::timeout(WAIT, guest.read_to_end(&mut rest)).await;
    assert!(
        matches!(eof, Ok(Ok(0))),
        "the connection stayed open: {eof:?}"
    );
    assert!(
        path.exists(),
        "the driver releases the socket file, not the vmm"
    );
    let err = UnixStream::connect(&path).await.unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::ConnectionRefused);
    server.abort();
}

/// A dropped guard SIGKILLs its VMM without waiting, so it keeps the VMM's pidfile and sockets,
/// relay sockets included (the next operation's reconcile releases them once the VMM is gone);
/// without a VMM it removes them. Its temp files go either way.
#[tokio::test]
async fn dropping_an_armed_guard_kills_the_vmm_and_keeps_its_pidfile() {
    let dir = tempfile::tempdir().unwrap();
    let layout = VmLayout::new(&cfg_in(dir.path(), None, false), ID).unwrap();
    let vmm = stand_in(&layout, Relays::default());
    let pid = vmm.pid().unwrap();
    let tmp = layout.root().join("snapshot.tmp");
    std::fs::create_dir_all(&tmp).unwrap();
    let mut leftovers = layout.sockets();
    leftovers.push(layout.pidfile());
    for p in &leftovers {
        std::fs::write(p, b"").unwrap();
    }
    std::fs::write(layout.workspace(), b"data").unwrap();

    let mut guard = super::super::launcher::test_guard(&layout);
    guard.set_vmm(Box::new(vmm));
    guard.track_temp(tmp.clone());
    drop(guard);

    assert_killed(pid).await;
    assert!(!tmp.exists());
    assert!(leftovers.iter().all(|p| p.exists()), "released");
    assert!(layout.workspace().exists());

    std::fs::create_dir_all(&tmp).unwrap();
    let mut guard = super::super::launcher::test_guard(&layout);
    guard.track_temp(tmp.clone());
    drop(guard);
    assert!(!tmp.exists());
    assert!(leftovers.iter().all(|p| !p.exists()), "not released");
    assert!(layout.workspace().exists());
}

#[tokio::test]
async fn dropping_an_armed_guard_kills_an_adopted_vmm() {
    let dir = tempfile::tempdir().unwrap();
    let layout = VmLayout::new(&cfg_in(dir.path(), None, false), ID).unwrap();
    let (mut child, _stdin) = vmm_like(&layout);
    let owner = Owner::of(Path::new(ident::PROC), child.id(), &layout)
        .unwrap()
        .expect("our vmm");
    let mut guard = super::super::launcher::test_guard(&layout);
    guard.set_vmm(Box::new(Vmm::adopted(owner, api(&layout))));
    drop(guard);
    let status = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::task::spawn_blocking(move || child.wait().unwrap()),
    )
    .await
    .expect("the adopted vmm was not killed")
    .unwrap();
    assert_eq!(status.signal(), Some(libc::SIGKILL));
}

/// An adopted pid that no longer names the process adopted (it exited and the pid was reused:
/// another start time) is never signalled, by a dropped guard or by `terminate`.
#[tokio::test]
async fn an_adopted_pid_reused_by_another_process_is_not_signalled() {
    let dir = tempfile::tempdir().unwrap();
    let (mut other, proc, layout, owner) = adopted_sleep(dir.path());
    let root = std::fs::canonicalize(layout.root()).unwrap();
    fake_proc(&proc, other.id(), &root, 8);
    assert!(!owner.holds());

    let mut guard = super::super::launcher::test_guard(&layout);
    guard.set_vmm(Box::new(Vmm::adopted(owner.clone(), api(&layout))));
    drop(guard);
    let vmm = Vmm::adopted(owner, api(&layout));
    vmm.terminate(WAIT).await.unwrap();
    assert!(other.try_wait().unwrap().is_none(), "reused pid signalled");
    other.kill().unwrap();
    other.wait().unwrap();
}

/// An adopted VMM that `/proc` can no longer identify may still run: a dropped guard neither
/// signals it nor removes its pidfile and sockets.
#[test]
fn a_dropped_guard_keeps_the_pidfile_of_an_unidentifiable_vmm() {
    let dir = tempfile::tempdir().unwrap();
    let (mut other, proc, layout, owner) = adopted_sleep(dir.path());
    let link = proc.join(other.id().to_string()).join("root");
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(&link, &link).unwrap();
    for p in [layout.api_socket(), layout.pidfile()] {
        std::fs::write(p, b"").unwrap();
    }

    let mut guard = super::super::launcher::test_guard(&layout);
    guard.set_vmm(Box::new(Vmm::adopted(owner, api(&layout))));
    drop(guard);
    assert!(layout.pidfile().exists() && layout.api_socket().exists());
    assert!(other.try_wait().unwrap().is_none(), "signalled");
    other.kill().unwrap();
    other.wait().unwrap();
}

#[tokio::test]
async fn a_disarmed_guard_leaves_the_vmm_running() {
    let dir = tempfile::tempdir().unwrap();
    let layout = VmLayout::new(&cfg_in(dir.path(), None, false), ID).unwrap();
    let vmm = stand_in(&layout, Relays::default());
    std::fs::write(layout.api_socket(), b"").unwrap();
    let mut guard = super::super::launcher::test_guard(&layout);
    guard.set_vmm(Box::new(vmm));
    let vmm = guard.take_vmm().unwrap();
    guard.disarm();
    let pid = vmm.pid().unwrap();
    assert!(alive(pid));
    assert!(layout.api_socket().exists());
    vmm.terminate(Duration::from_secs(10)).await.unwrap();
    assert!(!alive(pid));
}
