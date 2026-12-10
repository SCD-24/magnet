//! Tests of `FirecrackerDriver` that need no KVM: observation of the filesystem, refusal paths,
//! the per-VM lock, archiving, stop and cleanup with stand-in processes. Adoption: `adopt_tests.rs`.

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixListener;
use tokio::task::JoinHandle;

use super::archive::tests::{env, hibernated, Env};
use super::process::tests::{assert_killed, vmm_like};
use super::process::Vmm;
use super::*;
use crate::driver::DriverErrorKind;
use crate::machine::VmKind;

pub(super) const ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";

pub(super) fn spec(id: &str) -> VmSpec {
    VmSpec {
        id: id.into(),
        user_id: "user".into(),
        kind: VmKind::Shared,
        agent_id: None,
        image_version: "base-1".into(),
        size: None,
        fresh_root: false,
    }
}

pub(super) async fn driver(env: &Env) -> FirecrackerDriver {
    FirecrackerDriver::open(env.cfg.clone()).await.unwrap()
}

pub(super) fn layout(env: &Env) -> VmLayout {
    VmLayout::new(&env.cfg, ID).unwrap()
}

/// Registers `sleep 60` as the VM's VMM, in `state`; returns its pid.
pub(super) fn register_stand_in(d: &FirecrackerDriver, l: &VmLayout, state: VmmState) -> u32 {
    std::fs::create_dir_all(l.run_dir()).unwrap();
    let child = process::spawn(&["sleep".into(), "60".into()], &l.log()).unwrap();
    let pid = child.id().unwrap();
    let api = api::ApiClient::new(l.api_socket(), Duration::from_secs(1));
    d.put(ID, Box::new(Vmm::from_child(child, api)), state);
    pid
}

/// The requests a stand-in API received, in order, each as `<request line> <body>`.
pub(super) type Seen = Arc<std::sync::Mutex<Vec<String>>>;

/// Answers each request on `socket` with the status and body `reply` picks from its request
/// line, standing in for Firecracker's API.
pub(super) fn serve(
    socket: &Path,
    reply: impl Fn(&str) -> (u16, &'static str) + Send + 'static,
) -> JoinHandle<()> {
    serve_seen(socket, reply).0
}

/// [`serve`], also recording each request it answers.
pub(super) fn serve_seen(
    socket: &Path,
    reply: impl Fn(&str) -> (u16, &'static str) + Send + 'static,
) -> (JoinHandle<()>, Seen) {
    let listener = UnixListener::bind(socket).unwrap();
    let seen = Seen::default();
    let log = seen.clone();
    let task = tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let Some(request) = read_request(&mut stream).await else {
                continue;
            };
            let line = request.lines().next().unwrap_or_default().to_string();
            let body = request.split_once("\r\n\r\n").map_or("", |(_, b)| b);
            log.lock().unwrap().push(format!("{line} {body}"));
            let (status, body) = reply(&line);
            let response = format!(
                "HTTP/1.1 {status} X\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        }
    });
    (task, seen)
}

/// One request: its head and `Content-Length` bytes of body; `None` if the client hung up.
async fn read_request(stream: &mut tokio::net::UnixStream) -> Option<String> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    let mut want = None;
    while want.is_none_or(|n| buf.len() < n) {
        let n = stream.read(&mut chunk).await.ok().filter(|n| *n > 0)?;
        buf.extend_from_slice(&chunk[..n]);
        if want.is_none() {
            if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&buf[..end]).to_ascii_lowercase();
                let len = head
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length:"))
                    .map_or(0, |v| v.trim().parse().unwrap());
                want = Some(end + 4 + len);
            }
        }
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// The reply of a running guest: `GET /` reports it running, any other request is a 204.
pub(super) fn running(line: &str) -> (u16, &'static str) {
    if line.starts_with("GET ") {
        (200, r#"{"state":"Running"}"#)
    } else {
        (204, "")
    }
}

/// Answers `GET /` as a running guest and every other request with 204.
pub(super) fn serve_running(socket: &Path) -> JoinHandle<()> {
    serve(socket, running)
}

#[tokio::test]
async fn a_vm_never_seen_observes_empty_and_stops_cleanly() {
    let env = env();
    let d = driver(&env).await;
    assert_eq!(d.observe(&spec(ID)).await.unwrap(), Observed::default());
    d.stop(&spec(ID)).await.unwrap();
    d.stop(&spec(ID)).await.unwrap();
    assert_eq!(d.observe(&spec(ID)).await.unwrap(), Observed::default());
}

#[tokio::test]
async fn unmet_preconditions_are_refused_before_anything_spawns() {
    let env = env();
    let d = driver(&env).await;
    let vm = spec(ID);
    for (op, err) in [
        ("pause", d.pause(&vm).await),
        ("resume", d.resume(&vm).await),
        ("hibernate", d.hibernate(&vm).await),
        ("restore", d.restore(&vm).await.map(|_| ())),
        (
            "restore_archived",
            d.restore_archived(&vm).await.map(|_| ()),
        ),
    ] {
        let err = err.expect_err(op);
        assert!(err.message().starts_with(op), "{op}: {err}");
        let nothing = op == "restore_archived";
        assert_eq!(
            err.kind() == DriverErrorKind::NothingArchived,
            nothing,
            "{op}"
        );
    }
    assert!(d
        .start(&spec("../etc"))
        .await
        .unwrap_err()
        .message()
        .contains("invalid vm id"));
    assert!(d.observe(&spec("a/b")).await.is_err());
    assert!(!layout(&env).run_dir().exists(), "nothing was launched");
}

#[tokio::test]
async fn has_vmm_is_true_for_a_registered_running_or_paused_vmm_or_one_in_flight() {
    let env = env();
    let d = driver(&env).await;
    let l = layout(&env);
    assert!(!d.has_vmm(&spec(ID)).await.unwrap(), "never seen");
    register_stand_in(&d, &l, VmmState::Running);
    assert!(d.has_vmm(&spec(ID)).await.unwrap(), "registered running");
    d.stop(&spec(ID)).await.unwrap();
    register_stand_in(&d, &l, VmmState::Paused);
    assert!(d.has_vmm(&spec(ID)).await.unwrap(), "registered paused");
    d.stop(&spec(ID)).await.unwrap();

    // An unregistered VMM: live, pidfile naming it, API socket present.
    let (mut child, _stdin) = vmm_like(&l);
    std::fs::write(l.pidfile(), format!("{}\n", child.id())).unwrap();
    let server = serve_running(&l.api_socket());
    assert!(d.has_vmm(&spec(ID)).await.unwrap(), "in flight");
    server.abort();
    std::fs::remove_file(l.api_socket()).unwrap();
    assert!(!d.has_vmm(&spec(ID)).await.unwrap(), "sockets released");
    let server = serve_running(&l.api_socket());
    assert!(d.has_vmm(&spec(ID)).await.unwrap(), "in flight again");
    child.kill().unwrap();
    child.wait().unwrap();
    server.abort();
    assert!(!d.has_vmm(&spec(ID)).await.unwrap(), "process gone");
}

#[tokio::test]
async fn observe_reads_the_snapshot_and_volume_from_disk() {
    let env = env();
    let d = driver(&env).await;
    hibernated(&layout(&env), true);
    let seen = d.observe(&spec(ID)).await.unwrap();
    assert_eq!(
        seen,
        Observed {
            vmm: VmmState::None,
            snapshot: true,
            archived: false,
            volume_id: Some("VOL1".into()),
        }
    );
    d.hibernate(&spec(ID)).await.unwrap();
}

#[tokio::test]
async fn has_snapshot_is_true_only_for_a_local_snapshot_with_its_workspace() {
    let env = env();
    let d = driver(&env).await;
    let l = layout(&env);
    assert!(!d.has_snapshot(&spec(ID)).await.unwrap(), "never seen");
    hibernated(&l, true);
    assert!(d.has_snapshot(&spec(ID)).await.unwrap(), "snapshot on disk");
    std::fs::remove_file(l.workspace()).unwrap();
    assert!(!d.has_snapshot(&spec(ID)).await.unwrap(), "no workspace");
}

#[tokio::test]
async fn has_snapshot_counts_a_cold_archive_only_when_it_holds_a_snapshot() {
    for (with_snapshot, expected) in [(true, true), (false, false)] {
        let env = env();
        let d = driver(&env).await;
        let l = layout(&env);
        assert!(!d.has_snapshot(&spec(ID)).await.unwrap(), "nothing");
        hibernated(&l, with_snapshot);
        d.archive(&spec(ID)).await.unwrap();
        assert!(!l.workspace().exists() && !local_snapshot(&l));
        assert_eq!(
            d.has_snapshot(&spec(ID)).await.unwrap(),
            expected,
            "archived, snapshot={with_snapshot}"
        );
    }
}

#[tokio::test]
async fn archive_moves_a_hibernated_vm_to_cold_storage_idempotently() {
    let env = env();
    let d = driver(&env).await;
    let l = layout(&env);
    hibernated(&l, true);
    d.archive(&spec(ID)).await.unwrap();
    let archived = Observed {
        vmm: VmmState::None,
        snapshot: false,
        archived: true,
        volume_id: Some("VOL1".into()),
    };
    assert_eq!(d.observe(&spec(ID)).await.unwrap(), archived);
    d.archive(&spec(ID)).await.unwrap();
    assert_eq!(d.observe(&spec(ID)).await.unwrap(), archived);
    assert!(!l.workspace().exists());
}

#[tokio::test]
async fn archive_is_refused_while_a_vmm_runs_and_stop_kills_it() {
    let env = env();
    let d = driver(&env).await;
    let l = layout(&env);
    hibernated(&l, false);
    let pid = register_stand_in(&d, &l, VmmState::Running);
    let err = d.archive(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("running vmm"), "{err}");
    assert!(l.workspace().exists() && !archive::archived(&env.cfg, &l).unwrap());
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::Running);

    d.stop(&spec(ID)).await.unwrap();
    assert!(!process::alive(pid));
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::None);
    d.archive(&spec(ID)).await.unwrap();
}

pub(super) const FAULT: &str = r#"{"fault_message":"injected"}"#;

#[tokio::test]
async fn a_failed_pause_leaves_the_vmm_registered_and_alive() {
    let env = env();
    let d = driver(&env).await;
    let l = layout(&env);
    let pid = register_stand_in(&d, &l, VmmState::Running);
    let server = serve(&l.api_socket(), |_| (400, FAULT));
    let err = d.pause(&spec(ID)).await.unwrap_err();
    assert!(
        err.message().contains("PATCH /vm") && err.message().contains("injected"),
        "{err}"
    );
    assert!(process::alive(pid));
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::Running);

    d.pause(&spec(ID)).await.unwrap_err();
    assert!(process::alive(pid), "a retry finds the same vmm");
    server.abort();
    d.stop(&spec(ID)).await.unwrap();
    assert!(!process::alive(pid));
}

#[tokio::test]
async fn a_failed_hibernate_keeps_the_vmm_paused_and_leaves_no_snapshot() {
    let env = env();
    let d = driver(&env).await;
    let l = layout(&env);
    hibernated(&l, false);
    let pid = register_stand_in(&d, &l, VmmState::Running);
    let server = serve(&l.api_socket(), |line| match line {
        l if l.starts_with("PUT /snapshot/create") => (400, FAULT),
        _ => (204, ""),
    });
    let err = d.hibernate(&spec(ID)).await.unwrap_err();
    assert!(err.message().contains("/snapshot/create"), "{err}");
    assert!(process::alive(pid));
    let seen = d.observe(&spec(ID)).await.unwrap();
    assert_eq!((seen.vmm, seen.snapshot), (VmmState::Paused, false));
    assert!(!l.snapshot_dir().exists(), "partial snapshot left behind");
    assert!(l.workspace().exists());
    server.abort();
    d.stop(&spec(ID)).await.unwrap();
}

/// A dropped operation kills its VMM and keeps every socket of the VM (relay sockets included)
/// for the next operation, which releases them all.
#[tokio::test]
async fn a_dropped_pause_kills_the_vmm() {
    let env = env();
    let d = driver(&env).await;
    let l = layout(&env);
    let pid = register_stand_in(&d, &l, VmmState::Running);
    for socket in l.sockets().iter().filter(|s| **s != l.api_socket()) {
        std::fs::write(socket, b"").unwrap();
    }
    // Accepts connections into its backlog and never answers.
    let silent = UnixListener::bind(l.api_socket()).unwrap();
    // Polled once: the request is in flight when the call is dropped.
    tokio::time::timeout(Duration::ZERO, d.pause(&spec(ID)))
        .await
        .expect_err("a silent vmm cannot answer");
    assert_killed(pid).await;
    assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::None);
    assert!(
        l.sockets().iter().all(|s| s.exists()),
        "released before the next operation"
    );
    drop(silent);
    d.stop(&spec(ID)).await.unwrap();
    let left: Vec<_> = l.sockets().into_iter().filter(|s| s.exists()).collect();
    assert!(left.is_empty(), "sockets left: {left:?}");
}

#[tokio::test(start_paused = true)]
async fn ops_on_one_vm_are_serialised_and_other_vms_proceed() {
    let env = env();
    let d = driver(&env).await;
    let held = d.lock(ID).await;
    let wait = Duration::from_secs(1);
    assert!(tokio::time::timeout(wait, d.lock(ID)).await.is_err());
    assert!(tokio::time::timeout(wait, d.stop(&spec(ID))).await.is_err());
    tokio::time::timeout(wait, d.stop(&spec("01J9ZK3Q4R5S6T7V8W9XYZABCE")))
        .await
        .expect("another vm is not blocked")
        .unwrap();
    drop(held);
    tokio::time::timeout(wait, d.stop(&spec(ID)))
        .await
        .unwrap()
        .unwrap();
}

/// Without the cold-tier marker (an unmounted archive directory) nothing reads or writes cold
/// storage: a boot with no local volume fails before creating one or deleting anything, and
/// archive and `restore_archived` fail and remove nothing.
#[tokio::test]
async fn a_missing_cold_tier_marker_fails_without_touching_volumes_or_archives() {
    let env = env();
    let d = driver(&env).await;
    let l = layout(&env);
    let marker = env.cfg.archive_dir.join(archive::COLD_TIER_MARKER);
    hibernated(&l, false);
    d.archive(&spec(ID)).await.unwrap();
    hibernated(&l, false);
    std::fs::write(l.volume_id(), "VOL2").unwrap();
    std::fs::remove_file(&marker).unwrap();

    let cold = layout::archive_dir(&env.cfg, ID).unwrap();
    let unavailable = |e: DriverError| {
        assert!(e.message().contains("cold tier unavailable"), "{e}");
        assert_eq!(e.kind(), DriverErrorKind::ColdTierUnavailable);
    };
    unavailable(d.archive(&spec(ID)).await.unwrap_err());
    assert_eq!(
        std::fs::read_to_string(cold.join("volume-id")).unwrap(),
        "VOL1"
    );
    assert!(cold.join(archive::MANIFEST).exists());
    assert_eq!(std::fs::read_to_string(l.volume_id()).unwrap(), "VOL2");
    unavailable(d.restore_archived(&spec(ID)).await.unwrap_err());
    assert!(cold.join(archive::MANIFEST).exists() && l.workspace().exists());

    let fresh = "01J9ZK3Q4R5S6T7V8W9XYZABCF";
    let fresh_layout = VmLayout::new(&env.cfg, fresh).unwrap();
    unavailable(d.start(&spec(fresh)).await.unwrap_err());
    std::fs::create_dir_all(fresh_layout.snapshot_dir()).unwrap();
    std::fs::write(fresh_layout.rootfs(), b"rootfs").unwrap();
    std::fs::write(fresh_layout.snapshot_mem(), b"memory").unwrap();
    unavailable(d.reset(&spec(fresh)).await.unwrap_err());
    assert!(
        !fresh_layout.workspace().exists(),
        "a fresh volume was created"
    );
    assert!(
        fresh_layout.rootfs().exists() && fresh_layout.snapshot_mem().exists(),
        "reset deleted files before failing"
    );
    assert!(d.observe(&spec(fresh)).await.is_err());
}
