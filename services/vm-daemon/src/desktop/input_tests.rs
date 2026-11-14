//! Tests of agent input validation and the display and control gates of `agent_input`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::Notify;

use super::capture_tests::{mode_line, reply_mode};
use super::input::{
    agent_id_of_user, service_name, user_name, xdotool_args, InputOutput, CONTENT_TYPE_JSON,
};
use super::session::{DesktopConfig, DesktopManager, DesktopRequest};
use super::session_tests::{
    healthy_host, manager, req, running, strings, AGENT, OTHER, OTHER_UNIT, TEST_CAP, USER,
};
use crate::desktop_ready::fake::FakeProbe;
use crate::error::DesktopError;
use crate::host::{Cmd, FakeHost, Host, HostError, Limited, Limits, Output};
use crate::shared::VmKind;

/// The `xdotool` line of `AGENT` on display 3 with these arguments.
fn xdotool_line(xdo: &str) -> String {
    format!("runuser -u {USER} -- env DISPLAY=:3 XAUTHORITY=/run/magnet/{USER}/Xauthority xdotool {xdo}")
}

/// The JSON result of a successful input, checked to be JSON.
fn observation(out: &InputOutput) -> Value {
    assert_eq!(out.content_type, CONTENT_TYPE_JSON);
    serde_json::from_slice(&out.result).unwrap()
}

#[tokio::test(start_paused = true)]
async fn every_xdotool_input_runs_as_the_agent_between_a_hash_and_an_observation() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    reply_mode(&host, &m, "hash", &json!({"hash": "aa"}));
    let focused = json!({"window_title": "Shop", "role": "entry", "name": "Qty"});
    let observed = json!({"hash": "bb", "focused": focused});
    reply_mode(&host, &m, "observe", &observed);
    for (kind, args, xdo) in [
        ("move", &["5", "6"][..], "mousemove 5 6"),
        ("click", &["1"], "click 1"),
        ("type", &["hi"], "type --delay 5 -- hi"),
        ("key", &["ctrl+l"], "key -- ctrl+l"),
        ("scroll", &["down", "2"], "click --repeat 2 --delay 50 5"),
    ] {
        let before = host.lines().len();
        let out = m.agent_input(AGENT, 3, kind, &strings(args)).await.unwrap();
        let expected = json!({"changed": true, "focused": focused});
        assert_eq!(observation(&out), expected, "{kind}");
        let lines = &host.lines()[before..];
        assert_eq!(lines.len(), 3, "{kind}");
        assert!(lines[0].starts_with(&mode_line(&m, "hash")), "{kind}");
        assert_eq!(lines[1], xdotool_line(xdo), "{kind}");
        assert!(lines[2].starts_with(&mode_line(&m, "observe")), "{kind}");
    }
}

#[tokio::test]
async fn agent_input_is_refused_unless_it_names_the_display_of_the_agents_desktop() {
    let host = healthy_host();
    let click = ["1".to_string()];
    let err = manager(&host).agent_input(AGENT, 3, "click", &click).await;
    assert_eq!(err, Err(DesktopError::DisplayMismatch), "no desktop yet");
    let (m, before) = running(&host).await;
    let err = m.agent_input(AGENT, 4, "click", &click).await;
    assert_eq!(err, Err(DesktopError::DisplayMismatch));
    assert_eq!(host.lines().len(), before);

    let other = DesktopRequest {
        agent_id: "01ARZ3NDEKTSV4RRFFQ69G5FAX".into(),
        ..req(VmKind::Shared, false)
    };
    assert_eq!(m.ensure(&other).await, Err(DesktopError::DisplayMismatch));
    let err = m.agent_input(&other.agent_id, 3, "click", &click).await;
    assert_eq!(err, Err(DesktopError::DisplayMismatch));

    host.reply("systemctl is-active", 0, "");
    let moved = DesktopRequest {
        display: 5,
        ..req(VmKind::Isolated, false)
    };
    assert_eq!(
        m.ensure(&moved).await.unwrap().display,
        3,
        "a running desktop keeps its display"
    );
    let err = m.agent_input(AGENT, 5, "click", &click).await;
    assert_eq!(err, Err(DesktopError::DisplayMismatch));

    m.stop(AGENT).await.unwrap();
    let err = m.agent_input(AGENT, 3, "click", &click).await;
    assert_eq!(
        err,
        Err(DesktopError::DisplayMismatch),
        "a stopped desktop has no display"
    );
}

#[tokio::test(start_paused = true)]
async fn after_a_daemon_restart_the_display_is_read_from_the_running_unit() {
    let host = healthy_host();
    host.reply("systemctl is-active", 0, "");
    let bin = DesktopConfig::default().session_bin;
    let shown = format!("{{ path={bin} ; argv[]={bin} 7 /run/s ; pid=1 }}\n");
    host.reply("systemctl show --property=ExecStart", 0, &shown);
    let m = manager(&host);
    assert_eq!(
        m.ensure(&req(VmKind::Isolated, false))
            .await
            .unwrap()
            .display,
        7
    );
    let click = ["1".to_string()];
    let err = m.agent_input(AGENT, 3, "click", &click).await;
    assert_eq!(
        err,
        Err(DesktopError::DisplayMismatch),
        "the requested display"
    );
    m.agent_input(AGENT, 7, "click", &click).await.unwrap();

    host.reply(
        "systemctl show --property=ExecStart",
        0,
        "{ argv[]=/bin/sh 7 ; }",
    );
    let fresh = manager(&host);
    let err = fresh
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap_err();
    assert!(matches!(err, DesktopError::Policy(_)), "{err}");
    let err = fresh.agent_input(AGENT, 3, "click", &click).await;
    assert_eq!(err, Err(DesktopError::DisplayMismatch));
}

/// A [`FakeHost`] that holds the first command whose line contains `marker` in flight: it signals
/// `entered` and runs only once `release` is notified, so a test can act while it runs. Only the
/// first match is held, so a second match can never wait for a release that is not coming.
struct GatedHost {
    inner: Arc<FakeHost>,
    marker: &'static str,
    held: AtomicBool,
    entered: Notify,
    release: Notify,
}

impl GatedHost {
    async fn gate(&self, cmd: &Cmd) {
        if cmd.line().contains(self.marker) && !self.held.swap(true, Ordering::SeqCst) {
            self.entered.notify_one();
            self.release.notified().await;
        }
    }
}

#[async_trait]
impl Host for GatedHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        self.gate(cmd).await;
        self.inner.run(cmd).await
    }

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        self.gate(cmd).await;
        self.inner.run_limited(cmd, limits).await
    }

    fn exists(&self, path: &str) -> bool {
        self.inner.exists(path)
    }
}

/// `AGENT`'s desktop running on display 3 behind a [`GatedHost`] holding `marker` in flight.
async fn gated(marker: &'static str) -> (Arc<GatedHost>, DesktopManager, tempfile::TempDir) {
    let host = Arc::new(GatedHost {
        inner: healthy_host(),
        marker,
        held: AtomicBool::new(false),
        entered: Notify::new(),
        release: Notify::new(),
    });
    let home = tempfile::tempdir().unwrap();
    let cfg = DesktopConfig {
        home_root: home.path().to_str().unwrap().into(),
        ready_timeout: TEST_CAP,
        ..DesktopConfig::default()
    };
    let m = DesktopManager::with_probe(host.clone(), cfg, FakeProbe::ready_after(0));
    m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
    (host, m, home)
}

/// Takes the lock while `host`'s gated command runs, checks that a new input is refused and runs
/// nothing, then lets the gated command finish. Fails, rather than hangs, when no command matched.
async fn take_over_mid_flight(host: &GatedHost, m: &DesktopManager) {
    let entered = tokio::time::timeout(TEST_CAP, host.entered.notified()).await;
    assert!(entered.is_ok(), "the gated command never started");
    m.set_control(AGENT, true).unwrap();
    let before = host.inner.lines().len();
    let err = m.agent_input(AGENT, 3, "click", &strings(&["1"])).await;
    assert_eq!(err, Err(DesktopError::ControlHeldByUser), "a new input");
    assert_eq!(
        host.inner.lines().len(),
        before,
        "the refused input ran nothing"
    );
    host.release.notify_one();
}

// In-flight calls finishing after a takeover is the agreed behaviour, not a defect.
#[tokio::test(start_paused = true)]
async fn a_running_exec_finishes_after_the_user_takes_over_and_new_input_is_refused() {
    let exec_line = "systemd-run --unit=magnet-exec-";
    let (host, m, _home) = gated(exec_line).await;
    let timeout = token_verify::input::EXEC_TIMEOUT_MAX_S.to_string();
    // The fake host never runs the command; only the gated `systemd-run` line matters.
    let args = strings(&["true", &timeout]);
    let (out, ()) = tokio::join!(
        m.agent_input(AGENT, 3, "exec", &args),
        take_over_mid_flight(&host, &m)
    );
    let result = observation(&out.unwrap());
    assert_eq!(
        (&result["exit_code"], &result["timed_out"]),
        (&json!(0), &json!(false))
    );
    let lines = host.inner.lines();
    let execs = lines.iter().filter(|l| l.starts_with(exec_line)).count();
    assert_eq!(execs, 1);
    let stops: Vec<_> = lines
        .iter()
        .filter(|l| !l.starts_with(exec_line) && l.contains("magnet-exec-"))
        .filter(|l| l.contains("stop") || l.contains("kill"))
        .collect();
    assert!(stops.is_empty(), "the exec unit was not stopped: {stops:?}");
    assert!(m.is_held_by_user(AGENT).unwrap());
}

// In-flight calls finishing after a takeover is the agreed behaviour, not a defect.
#[tokio::test(start_paused = true)]
async fn a_running_type_finishes_its_whole_text_after_the_user_takes_over() {
    let (host, m, _home) = gated("xdotool type").await;
    let typed = strings(&["hello world"]);
    let (out, ()) = tokio::join!(
        m.agent_input(AGENT, 3, "type", &typed),
        take_over_mid_flight(&host, &m)
    );
    out.unwrap();
    let lines = host.inner.lines();
    let line = xdotool_line("type --delay 5 -- hello world");
    let typed_lines = lines.iter().filter(|l| **l == line).count();
    assert_eq!(typed_lines, 1, "the whole text, once");
    assert!(!lines.iter().any(|l| l.ends_with("xdotool click 1")));
}

#[tokio::test(start_paused = true)]
async fn during_a_hold_only_the_program_and_wake_kinds_pass_the_control_gate() {
    use token_verify::input::{is_control_free, CONTROL_FREE_KINDS};
    let free = [
        "list_programs",
        "program_logs",
        "stop_program",
        "keep_program_awake",
        "wake_when",
        "list_wakes",
        "cancel_wake",
    ];
    assert_eq!(CONTROL_FREE_KINDS, free);
    let host = healthy_host();
    let (m, before) = running(&host).await;
    m.set_control(AGENT, true).unwrap();
    for (kind, args) in [
        ("screenshot", &[][..]),
        ("ui_tree", &[]),
        ("wait_for", &["Saved", "10", "false"]),
        ("exec", &["true", "5"]),
        ("start_program", &["web", "sleep 1"]),
        ("click", &["1"]),
        ("type", &["hi"]),
        ("key", &["ctrl+l"]),
        ("scroll", &["down"]),
        ("set_value", &["1", "2", "v"]),
    ] {
        assert!(!is_control_free(kind), "{kind}");
        let err = m.agent_input(AGENT, 3, kind, &strings(args)).await;
        assert_eq!(err, Err(DesktopError::ControlHeldByUser), "{kind}");
    }
    assert_eq!(host.lines().len(), before, "no blocked kind ran anything");
    for (kind, args) in [
        ("list_programs", &[][..]),
        ("program_logs", &["web", "200"]),
        ("stop_program", &["web"]),
        ("keep_program_awake", &["web", "5"]),
    ] {
        assert!(is_control_free(kind), "{kind}");
        let got = m.agent_input(AGENT, 3, kind, &strings(args)).await;
        assert_ne!(got, Err(DesktopError::ControlHeldByUser), "{kind}");
    }
}

/// A host where `OTHER`'s desktop unit runs on display 5, left over from before a restart.
fn host_with_other_on_5() -> Arc<FakeHost> {
    let host = healthy_host();
    let bin = DesktopConfig::default().session_bin;
    let listed = format!("{OTHER_UNIT} loaded active running {OTHER_UNIT}\n");
    host.reply("systemctl list-units", 0, &listed);
    let shown = format!("{{ path={bin} ; argv[]={bin} 5 /run/s ; pid=1 }}\n");
    let show = format!("systemctl show --property=ExecStart --value {OTHER_UNIT}");
    host.reply(&show, 0, &shown);
    host
}

fn on_display(display: i32) -> DesktopRequest {
    DesktopRequest {
        display,
        ..req(VmKind::Shared, false)
    }
}

fn started(host: &FakeHost) -> bool {
    host.lines().iter().any(|l| l.starts_with("systemd-run"))
}

#[tokio::test(start_paused = true)]
async fn after_a_daemon_restart_another_agents_running_display_is_refused() {
    let host = host_with_other_on_5();
    let m = manager(&host);
    assert_eq!(
        m.ensure(&on_display(5)).await,
        Err(DesktopError::DisplayMismatch)
    );
    assert!(!started(&host), "nothing is started on the other's display");
    let click = ["1".to_string()];
    let err = m.agent_input(AGENT, 5, "click", &click).await;
    assert_eq!(err, Err(DesktopError::DisplayMismatch));
    m.agent_input(OTHER, 5, "click", &click).await.unwrap();
    assert_eq!(m.ensure(&on_display(3)).await.unwrap().display, 3);
}

/// Scripts the host so that reading the running desktops fails one way.
type Breaker = fn(&FakeHost);

fn list_units(host: &FakeHost, status: i32, listed: &str) {
    host.reply("systemctl list-units", status, listed);
}

fn show_other(host: &FakeHost, status: i32, shown: &str) {
    let show = format!("systemctl show --property=ExecStart --value {OTHER_UNIT}");
    host.reply(&show, status, shown);
}

/// Also lists `AGENT`'s unit, started on display 5 like `OTHER`'s.
fn agent_also_on_5(host: &FakeHost) {
    let unit = format!("magnet-desktop-{}.service", AGENT.to_ascii_lowercase());
    list_units(host, 0, &format!("{OTHER_UNIT} loaded\n{unit} loaded\n"));
    let bin = DesktopConfig::default().session_bin;
    let shown = format!("{{ path={bin} ; argv[]={bin} 5 /run/s ; pid=1 }}\n");
    host.reply(
        &format!("systemctl show --property=ExecStart --value {unit}"),
        0,
        &shown,
    );
}

#[tokio::test]
async fn ensure_fails_closed_when_the_running_desktops_cannot_be_read() {
    let unreadable: [(&str, Breaker); 5] = [
        ("list-units fails", |h| list_units(h, 1, "")),
        ("unexpected unit", |h| {
            list_units(h, 0, "magnet-desktop-x.service loaded\n");
        }),
        ("show fails", |h| show_other(h, 1, "")),
        ("no display", |h| show_other(h, 0, "{ argv[]=/bin/sh 5 ; }")),
        ("two units on one display", agent_also_on_5),
    ];
    for (case, break_it) in unreadable {
        let host = host_with_other_on_5();
        break_it(&host);
        let err = manager(&host).ensure(&on_display(5)).await.unwrap_err();
        assert!(matches!(err, DesktopError::Policy(_)), "{case}: {err}");
        assert!(!started(&host), "{case}");
    }

    let host = host_with_other_on_5();
    host.reply("systemctl list-units", 1, "");
    let m = manager(&host);
    assert!(m.ensure(&on_display(5)).await.is_err());
    host.reply("systemctl list-units", 0, &format!("{OTHER_UNIT} loaded\n"));
    assert_eq!(
        m.ensure(&on_display(5)).await,
        Err(DesktopError::DisplayMismatch),
        "a failed read is retried on the next ensure"
    );
}

#[tokio::test(start_paused = true)]
async fn a_failed_stop_keeps_the_display_binding() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    host.reply("systemctl stop", 1, "");
    assert!(matches!(
        m.stop(AGENT).await,
        Err(DesktopError::CommandFailed { status: 1, .. })
    ));
    m.agent_input(AGENT, 3, "click", &["1".to_string()])
        .await
        .unwrap();
}

#[tokio::test(start_paused = true)]
async fn agent_input_is_refused_while_the_user_holds_the_lock_and_runs_nothing() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    m.set_control(AGENT, true).unwrap();
    assert!(m.is_held_by_user(AGENT).unwrap());
    let typed = strings(&["hello"]);
    let err = m.agent_input(AGENT, 3, "type", &typed).await.unwrap_err();
    assert_eq!(err, DesktopError::ControlHeldByUser);
    assert_eq!(host.lines().len(), before, "no hash, xdotool or observe");
    m.set_control(AGENT, false).unwrap();
    let out = m.agent_input(AGENT, 3, "type", &typed).await.unwrap();
    assert_eq!(observation(&out)["observation_error"], "observe failed");
    let lines = &host.lines()[before..];
    assert_eq!(lines.len(), 3, "hash, xdotool and observe");
    assert_eq!(lines[1], xdotool_line("type --delay 5 -- hello"));
}

#[tokio::test(start_paused = true)]
async fn the_gate_is_per_agent() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    m.set_control(AGENT, true).unwrap();
    let other = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
    m.ensure(&DesktopRequest {
        agent_id: other.into(),
        display: 4,
        ..req(VmKind::Shared, false)
    })
    .await
    .unwrap();
    assert!(!m.is_held_by_user(other).unwrap());
    m.agent_input(other, 4, "key", &["ctrl+l".to_string()])
        .await
        .unwrap();
}

#[tokio::test]
async fn agent_input_rejects_malformed_actions_before_touching_the_host() {
    let host = healthy_host();
    let m = manager(&host);
    let s = |v: &[&str]| v.iter().map(|x| (*x).to_string()).collect::<Vec<_>>();
    for (kind, args) in [
        ("drag", s(&[])),
        ("click", s(&["9"])),
        ("move", s(&["1"])),
        ("move", s(&["a", "b"])),
        ("key", s(&["ctrl; rm -rf /"])),
        ("type", s(&[""])),
        ("scroll", s(&["up", "21"])),
        ("wait_for", s(&["Saved"])),
        ("set_value", s(&["1", "2"])),
    ] {
        let err = m.agent_input(AGENT, 3, kind, &args).await.unwrap_err();
        assert!(matches!(err, DesktopError::InvalidArgument(_)), "{kind}");
    }
    assert!(matches!(
        m.agent_input("nope", 3, "click", &s(&["1"])).await,
        Err(DesktopError::InvalidArgument(_))
    ));
    assert!(matches!(
        m.agent_input(AGENT, 0, "click", &s(&["1"])).await,
        Err(DesktopError::InvalidArgument(_))
    ));
    assert_eq!(host.lines().len(), 0);
}

fn args_of(kind: &str, args: &[&str]) -> Result<Vec<String>, DesktopError> {
    xdotool_args(kind, &strings(args))
}

#[test]
fn click_with_coordinates_is_one_mousemove_and_click() {
    assert_eq!(
        args_of("click", &["1", "640", "400"]),
        Ok(strings(&["mousemove", "640", "400", "click", "1"]))
    );
    assert_eq!(args_of("click", &["3"]), Ok(strings(&["click", "3"])));
}

#[test]
fn click_rejects_one_coordinate_and_non_integers() {
    for args in [
        &["1", "5"][..],
        &["1", "5", "-3"],
        &["1", "5", "x"],
        &["1", "5", ""],
        &["4", "5", "6"],
        &["1", "5", "6", "7"],
    ] {
        let err = args_of("click", args);
        assert!(
            matches!(err, Err(DesktopError::InvalidArgument(_))),
            "{args:?}"
        );
    }
}

#[test]
fn scroll_maps_all_four_directions_to_wheel_buttons() {
    for (direction, button) in [("up", "4"), ("down", "5"), ("left", "6"), ("right", "7")] {
        assert_eq!(
            args_of("scroll", &[direction]),
            Ok(strings(&["click", button]))
        );
    }
    assert!(args_of("scroll", &["sideways"]).is_err());
}

#[test]
fn scroll_repeats_its_amount_and_moves_to_its_point_first() {
    assert_eq!(
        args_of("scroll", &["up", "1"]),
        Ok(strings(&["click", "4"]))
    );
    assert_eq!(
        args_of("scroll", &["down", "20"]),
        Ok(strings(&["click", "--repeat", "20", "--delay", "50", "5"]))
    );
    assert_eq!(
        args_of("scroll", &["left", "1", "10", "20"]),
        Ok(strings(&["mousemove", "10", "20", "click", "6"]))
    );
    assert_eq!(
        args_of("scroll", &["right", "3", "10", "20"]),
        Ok(strings(&[
            "mousemove",
            "10",
            "20",
            "click",
            "--repeat",
            "3",
            "--delay",
            "50",
            "7"
        ]))
    );
    for bad in [
        &["up", "0"][..],
        &["up", "21"],
        &["up", "-1"],
        &["up", "x"],
        &["up", "2", "10"],
        &["up", "2", "10", "y"],
        &["up", "2", "10", "20", "30"],
    ] {
        assert!(args_of("scroll", bad).is_err(), "{bad:?}");
    }
}

#[test]
fn type_waits_five_milliseconds_between_characters() {
    assert_eq!(
        args_of("type", &["hi"]),
        Ok(strings(&["type", "--delay", "5", "--", "hi"]))
    );
}

#[test]
fn user_and_unit_names_keep_their_literal_form() {
    let id = AGENT.to_ascii_lowercase();
    assert_eq!(user_name(&id), format!("agent-{id}"));
    assert_eq!(service_name(&id), format!("magnet-desktop-{id}.service"));
    assert_eq!(agent_id_of_user(&user_name(&id)).as_deref(), Some(AGENT));
}
