//! Tests of the desktop lifecycle (`ensure` / `stop`), plus the helpers the sibling desktop tests share.

use std::ops::Deref;
use std::sync::Arc;
use std::time::Duration;

use super::input::user_name;
use super::session::{DesktopConfig, DesktopManager, DesktopRequest};
use crate::desktop_ready::fake::FakeProbe;
use crate::desktop_ready::SocketProbe;
use crate::error::DesktopError;
use crate::host::FakeHost;
use crate::shared::VmKind;
use crate::transport::Transport;

pub(super) const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
pub(super) const USER: &str = "agent-01arz3ndektsv4rrffq69g5faw";
/// Cap of every test manager: independent of `VM_DAEMON_DESKTOP_READY_SECS`.
pub(super) const TEST_CAP: Duration = Duration::from_secs(1);
/// Connects a never-answering socket costs before the cap: one per 200 ms pause, plus one.
pub(super) const CAP_POLLS: usize = 6;

pub(super) const OTHER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
pub(super) const OTHER_UNIT: &str = "magnet-desktop-01arz3ndektsv4rrffq69g5fax.service";

pub(super) fn req(kind: VmKind, shared_enabled: bool) -> DesktopRequest {
    DesktopRequest {
        agent_id: AGENT.into(),
        kind,
        shared_enabled,
        display: 3,
    }
}

/// A manager whose `home_root` is a temp dir that lives as long as it: the uid map is written there.
pub(super) struct TestManager {
    manager: DesktopManager,
    _home: tempfile::TempDir,
}

impl Deref for TestManager {
    type Target = DesktopManager;

    fn deref(&self) -> &DesktopManager {
        &self.manager
    }
}

pub(super) fn manager(host: &Arc<FakeHost>) -> TestManager {
    manager_with(host, FakeProbe::ready_after(0))
}

pub(super) fn manager_with(host: &Arc<FakeHost>, probe: Arc<dyn SocketProbe>) -> TestManager {
    let home = tempfile::tempdir().unwrap();
    let cfg = DesktopConfig {
        home_root: home.path().to_str().unwrap().into(),
        ready_timeout: TEST_CAP,
        ..DesktopConfig::default()
    };
    TestManager {
        manager: DesktopManager::with_probe(host.clone(), cfg, probe),
        _home: home,
    }
}

/// A host where the user does not exist until `useradd` ran, then has uid 20001.
fn fresh_host() -> Arc<FakeHost> {
    let host = Arc::new(FakeHost::new());
    host.reply("id -u", 1, "");
    host.reply("getent group", 2, "");
    host.reply("systemctl is-active", 3, "");
    host
}

pub(super) fn healthy_host() -> Arc<FakeHost> {
    let host = Arc::new(FakeHost::new());
    host.reply("id -u", 0, "20001\n");
    // Two agents never share a uid: the uid map refuses that.
    host.reply(
        &format!("id -u {}", user_name(&OTHER.to_ascii_lowercase())),
        0,
        "20002\n",
    );
    host.reply("systemctl is-active", 3, "");
    host
}

pub(super) fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| (*x).to_string()).collect()
}

/// A manager with `AGENT`'s desktop started on display 3, and the number of host lines so far.
pub(super) async fn running(host: &Arc<FakeHost>) -> (TestManager, usize) {
    let m = manager(host);
    m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
    (m, host.lines().len())
}

#[test]
fn the_user_name_fits_the_32_character_useradd_limit() {
    assert_eq!(user_name(&AGENT.to_ascii_lowercase()), USER);
    assert_eq!(USER.len(), 32);
}

#[tokio::test]
async fn rejects_ids_that_are_not_ulids_before_touching_the_host() {
    let host = fresh_host();
    let m = manager(&host);
    for bad in [
        "",
        "root",
        "../etc",
        "01ARZ3NDEKTSV4RRFFQ69G5FA;",
        "91ARZ3NDEKTSV4RRFFQ69G5FAW",
    ] {
        let mut r = req(VmKind::Isolated, false);
        r.agent_id = bad.into();
        assert!(matches!(
            m.ensure(&r).await,
            Err(DesktopError::InvalidArgument(_))
        ));
        assert!(matches!(
            m.stop(bad).await,
            Err(DesktopError::InvalidArgument(_))
        ));
    }
    let mut r = req(VmKind::Isolated, false);
    r.display = 0;
    assert!(matches!(
        m.ensure(&r).await,
        Err(DesktopError::InvalidArgument(_))
    ));
    assert_eq!(host.lines(), Vec::<String>::new());
}

#[tokio::test]
async fn creates_a_user_in_the_agent_uid_range() {
    let host = fresh_host();
    // After useradd the lookup succeeds: the longest prefix match wins.
    let m = manager(&host);
    let err = m.ensure(&req(VmKind::Isolated, false)).await.unwrap_err();
    // The scripted host never reports the user afterwards, which must be a policy error.
    assert!(matches!(err, DesktopError::Policy(_)), "{err}");
    let useradd = host
        .lines()
        .into_iter()
        .find(|l| l.starts_with("useradd"))
        .unwrap();
    assert!(useradd.contains("--uid 20000 --gid 20000"));
    assert!(useradd.contains(&format!("--home-dir {}", m.home(USER))));
    assert!(useradd.contains("--shell /usr/sbin/nologin"));
    assert!(useradd.ends_with(USER));
}

#[tokio::test]
async fn refuses_an_existing_user_with_a_system_uid() {
    let host = Arc::new(FakeHost::new());
    host.reply("id -u", 0, "1000\n");
    let err = manager(&host)
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap_err();
    assert!(matches!(err, DesktopError::Policy(_)));
    assert!(host.lines().iter().all(|l| !l.starts_with("systemd-run")));
}

#[tokio::test]
async fn ensure_builds_private_home_profile_run_dir_and_starts_the_unit() {
    let host = healthy_host();
    let m = manager(&host);
    let info = m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
    let home = m.home(USER);
    assert_eq!(info.user, USER);
    assert_eq!(info.display, 3);
    assert_eq!(info.vnc_socket, format!("/run/magnet/{USER}/vnc.sock"));
    let lines = host.lines();
    for expected in [
        format!("chown {USER}:{USER} {home}"),
        format!("chmod 0700 {home}"),
        format!("setpriv --reuid={USER} --regid={USER} --clear-groups --no-new-privs -- mkdir -p -m 700 -- {home}/.config {home}/.config/chromium-profile"),
        "install -d -m 0711 -o root -g root /run/magnet".to_string(),
        format!("install -d -m 0700 -o {USER} -g {USER} /run/magnet/{USER}"),
        format!("rm --force /run/magnet/{USER}/vnc.sock"),
    ] {
        assert!(lines.contains(&expected), "missing {expected}\n{lines:#?}");
    }
    assert!(lines.last().unwrap().starts_with("systemd-run "));
}

#[tokio::test]
async fn systemd_run_bounds_stop_time() {
    let host = healthy_host();
    manager(&host)
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap();
    let last = host.lines().last().unwrap().clone();
    assert!(last.contains("--property TimeoutStopSec=10"), "{last}");
}

const SLICE: &str = "magnet_agent_01arz3ndektsv4rrffq69g5faw.slice";

#[tokio::test]
async fn ensure_caps_the_agent_slice_before_it_starts_the_unit() {
    let host = healthy_host();
    manager(&host)
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap();
    let lines = host.lines();
    let cap = format!("systemctl set-property --runtime {SLICE} TasksMax=1024");
    let cap_at = lines.iter().position(|l| *l == cap).expect("the cap runs");
    let run = lines
        .iter()
        .position(|l| l.starts_with("systemd-run"))
        .unwrap();
    assert!(cap_at < run, "{lines:#?}");
}

#[tokio::test]
async fn a_failed_agent_slice_cap_fails_ensure_and_starts_nothing() {
    let host = healthy_host();
    host.reply(&format!("systemctl set-property --runtime {SLICE}"), 1, "");
    let err = manager(&host)
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap_err();
    assert!(
        matches!(err, DesktopError::CommandFailed { status: 1, .. }),
        "{err}"
    );
    assert!(host.lines().iter().all(|l| !l.starts_with("systemd-run")));
}

#[test]
fn the_default_desktop_config_is_tcp() {
    assert_eq!(DesktopConfig::default().transport, Transport::Tcp);
}

#[tokio::test]
async fn ensure_is_idempotent_for_a_running_desktop() {
    let host = healthy_host();
    host.reply("systemctl is-active", 0, "");
    let bin = DesktopConfig::default().session_bin;
    let shown = format!("{{ path={bin} ; argv[]={bin} 3 /run/s ; pid=1 }}\n");
    host.reply("systemctl show --property=ExecStart", 0, &shown);
    manager(&host)
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap();
    assert!(host.lines().iter().all(|l| !l.starts_with("systemd-run")));
}

#[tokio::test]
async fn ensure_waits_for_the_socket_of_a_desktop_it_just_started() {
    let host = healthy_host();
    let probe = FakeProbe::ready_after(3);
    let info = manager_with(&host, probe.clone())
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap();
    assert_eq!(info.display, 3);
    assert_eq!(probe.polls(), 4);
    assert!(host
        .lines()
        .iter()
        .all(|l| !l.starts_with("systemctl stop")));
}

#[tokio::test]
async fn a_desktop_that_never_gets_a_socket_is_stopped_and_ensure_fails() {
    let host = healthy_host();
    let probe = FakeProbe::never();
    let err = manager_with(&host, probe.clone())
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("desktop_not_ready"), "{err}");
    let lines = host.lines();
    let run = lines
        .iter()
        .position(|l| l.starts_with("systemd-run"))
        .unwrap();
    let stop = lines
        .iter()
        .position(|l| l.starts_with("systemctl stop"))
        .unwrap();
    assert!(run < stop, "{lines:#?}");
    assert!(lines.contains(&format!("rm --force /run/magnet/{USER}/vnc.sock")));
}

fn stops(host: &FakeHost) -> usize {
    let stop = |l: &String| l.starts_with("systemctl stop");
    host.lines().iter().filter(|l| stop(l)).count()
}

#[tokio::test]
async fn a_socket_that_answers_on_the_final_probe_under_the_lock_is_not_stopped() {
    let host = healthy_host();
    let probe = FakeProbe::ready_after(CAP_POLLS);
    let info = manager_with(&host, probe.clone())
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap();
    assert_eq!(info.display, 3);
    assert_eq!(probe.polls(), CAP_POLLS + 1);
    assert_eq!(stops(&host), 0);
}

/// Pauses once at the first pause until released, and never accepts.
#[derive(Default)]
struct GatedProbe {
    paused: tokio::sync::Notify,
    resume: tokio::sync::Notify,
    gated: std::sync::atomic::AtomicBool,
}

#[async_trait::async_trait]
impl SocketProbe for GatedProbe {
    async fn accepts(&self, _path: &str) -> bool {
        false
    }

    async fn pause(&self, _dur: Duration) {
        if !self.gated.swap(true, std::sync::atomic::Ordering::SeqCst) {
            self.paused.notify_one();
            self.resume.notified().await;
        }
    }
}

#[tokio::test]
async fn a_cap_does_not_stop_a_unit_a_newer_start_replaced() {
    let host = healthy_host();
    let probe = Arc::new(GatedProbe::default());
    let m = manager_with(&host, probe.clone());
    let r = req(VmKind::Isolated, false);
    let replace = async {
        probe.paused.notified().await;
        m.stop(AGENT).await.unwrap();
        assert!(m.bring_up(&r).await.unwrap().1.is_some());
        probe.resume.notify_one();
    };
    let (first, ()) = tokio::join!(m.ensure(&r), replace);
    assert!(first.unwrap_err().to_string().contains("desktop_not_ready"));
    let lines = host.lines();
    let last_run = lines.iter().rposition(|l| l.starts_with("systemd-run"));
    let last_stop = lines.iter().rposition(|l| l.starts_with("systemctl stop"));
    assert!(last_run > last_stop, "{lines:#?}");
    assert_eq!(stops(&host), 1, "only the explicit stop: {lines:#?}");
}

#[tokio::test]
async fn a_running_desktop_whose_socket_answers_returns_after_one_connect() {
    let host = healthy_host();
    host.reply("systemctl is-active", 0, "");
    let bin = DesktopConfig::default().session_bin;
    let shown = format!("{{ path={bin} ; argv[]={bin} 3 /run/s ; pid=1 }}\n");
    host.reply("systemctl show --property=ExecStart", 0, &shown);
    let probe = FakeProbe::ready_after(0);
    manager_with(&host, probe.clone())
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap();
    assert_eq!(probe.polls(), 1);
}

#[tokio::test]
async fn a_running_desktop_without_a_socket_fails_but_is_not_stopped() {
    let host = healthy_host();
    host.reply("systemctl is-active", 0, "");
    let bin = DesktopConfig::default().session_bin;
    let shown = format!("{{ path={bin} ; argv[]={bin} 3 /run/s ; pid=1 }}\n");
    host.reply("systemctl show --property=ExecStart", 0, &shown);
    let err = manager_with(&host, FakeProbe::never())
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("desktop_not_ready"), "{err}");
    assert!(host
        .lines()
        .iter()
        .all(|l| !l.starts_with("systemctl stop")));
}

#[tokio::test]
async fn stop_stops_the_unit_and_removes_the_socket_but_keeps_the_home() {
    let host = healthy_host();
    host.reply("systemctl stop", 5, "");
    manager(&host).stop(AGENT).await.unwrap();
    assert_eq!(
        host.lines(),
        [
            "systemctl stop magnet-desktop-01arz3ndektsv4rrffq69g5faw.service".to_string(),
            format!("rm --force /run/magnet/{USER}/vnc.sock"),
        ]
    );
}
