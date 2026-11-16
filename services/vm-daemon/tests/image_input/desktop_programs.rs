//! Proof that a program started in desktop mode reaches the agent's desktop and nothing else the
//! sandbox shuts out. Like `programs.rs`, the unit is the exact `systemd-run` line the daemon
//! generates for the vsock transport, run as root in the VM.

use std::sync::Arc;

use vm_daemon::desktop::{program_unit_name, DesktopConfig, DesktopManager, Screen};
use vm_daemon::host::FakeHost;
use vm_daemon::transport::Transport;

use super::*;

/// Binds below and at the port floor and reports what the kernel answered.
const BIND_PROBE: &str = r#"
import errno, socket
for port in (3128, 40999, 41000):
    s = socket.socket()
    try:
        s.bind(("127.0.0.1", port)); print("bind", port, "ok")
    except OSError as e:
        print("bind", port, errno.errorcode[e.errno])
    finally:
        s.close()
"#;

fn vsock_manager() -> DesktopManager {
    let cfg = DesktopConfig {
        transport: Transport::Vsock,
        ..DesktopConfig::default()
    };
    DesktopManager::new(Arc::new(FakeHost::new()), cfg)
}

/// Starts a program on the desktop `display` exactly as the daemon would on vsock; returns its unit.
fn start_on_desktop(vm: &Vm, id: &str, display: i32, name: &str, command: &str) -> String {
    let lower = id.to_ascii_lowercase();
    let m = vsock_manager();
    let unit = program_unit_name(&lower, "00112233aabbccdd", name);
    let agent_slice = m.agent_slice_limits(&lower);
    let slice = m.program_slice_limits(&lower);
    let unit_cmd = m.program_unit_on(
        &lower,
        &unit,
        name,
        command,
        false,
        Screen::Desktop(display),
    );
    for cmd in [agent_slice, slice, unit_cmd] {
        let mut args = vec![cmd.program.as_str()];
        args.extend(cmd.args.iter().map(String::as_str));
        exec(vm, &args).must("start the desktop program");
    }
    format!("{unit}.service")
}

/// Waits until the program has ended and returns its log.
fn log_when_finished(vm: &Vm, id: &str, unit: &str, name: &str) -> String {
    wait_until("the program to end", || {
        show(vm, unit, "SubState") != "running"
    });
    let home = user_of(id);
    sh(vm, &format!("cat /home/{home}/.magnet-programs/{name}.log")).must("read the program log")
}

async fn desktop_of(vm: &Vm, id: &str) -> i32 {
    let display = next_display();
    ensure_on(vm, id, false, display).await;
    wait_until("the X server to answer", || {
        as_agent_x(vm, id, display, "xdotool getmouselocation").ok()
    });
    display
}

#[tokio::test]
async fn a_desktop_program_opens_a_window_but_still_cannot_read_another_home_or_bind_low() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let (id, other) = (new_agent(), new_agent());
    let display = desktop_of(&vm, &id).await;
    ensure(&vm, &other, false).await;

    let window = "xterm -e sleep 30 & window_rc=1; i=0; \
        while [ $i -lt 40 ]; do \
        if xdotool search --onlyvisible --class xterm >/dev/null 2>&1; then window_rc=0; break; fi; \
        i=$((i+1)); sleep 0.5; done; \
        echo window_rc=$window_rc; kill %1";
    let unit = start_on_desktop(&vm, &id, display, "window-proof", window);
    let log = log_when_finished(&vm, &id, &unit, "window-proof");
    eprintln!("DESKTOP WINDOW PROOF\n{log}");
    assert!(
        log.contains("window_rc=0"),
        "no window on the desktop:\n{log}"
    );

    let home = format!("ls /home/{}; echo other_home_rc=$?", user_of(&other));
    let unit = start_on_desktop(&vm, &id, display, "home-proof", &home);
    let log = log_when_finished(&vm, &id, &unit, "home-proof");
    eprintln!("DESKTOP HOME PROOF\n{log}");
    assert!(
        !log.contains("other_home_rc=0"),
        "read another home:\n{log}"
    );

    let probe = format!("python3 -u -c '{BIND_PROBE}'");
    let unit = start_on_desktop(&vm, &id, display, "bind-proof", &probe);
    let log = log_when_finished(&vm, &id, &unit, "bind-proof");
    eprintln!("DESKTOP BIND PROOF\n{log}");
    for line in ["bind 3128 EACCES", "bind 40999 EACCES", "bind 41000 ok"] {
        assert!(log.contains(line), "missing {line}\n{log}");
    }
    stop(&vm, &other).await;
    stop(&vm, &id).await;
}

/// Starts `open-browser` on the desktop and waits until Chromium has written its profile's
/// `Local State` and a Chromium process of the profile runs. Returns the unit.
fn open_browser(vm: &Vm, id: &str, display: i32, name: &str) -> String {
    let unit = start_on_desktop(vm, id, display, name, "open-browser");
    let profile = format!("/home/{}/.config/chromium-profile", user_of(id));
    wait_until("Chromium to write its Local State", || {
        sh(vm, &format!("test -e '{profile}/Local State'")).ok()
    });
    let procs =
        sh(vm, &format!("pgrep -f -- '--user-data-dir={profile}'")).must("a Chromium process");
    assert_eq!(
        show(vm, &unit, "SubState"),
        "running",
        "{name} ended:\n{procs}"
    );
    unit
}

#[tokio::test]
async fn open_browser_runs_chromium_in_a_desktop_unit_and_starts_again_after_a_stop() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    let display = desktop_of(&vm, &id).await;

    let first = open_browser(&vm, &id, display, "browser-1");
    // 2G = 2147483648 bytes: the limits of the desktop unit the browser used to run in.
    assert_eq!(show(&vm, &first, "TasksMax"), "512");
    let agent_slice = format!("magnet_agent_{}.slice", id.to_ascii_lowercase());
    assert_eq!(
        show(&vm, &agent_slice, "TasksMax"),
        "1024",
        "twice the unit cap"
    );
    assert_eq!(show(&vm, &first, "MemoryMax"), "2147483648");
    exec(&vm, &["systemctl", "stop", &first]).must("stop the browser");

    let lock = format!(
        "/home/{}/.config/chromium-profile/SingletonLock",
        user_of(&id)
    );
    let stale = sh(&vm, &format!("test -L '{lock}'")).ok();
    eprintln!("SINGLETON LOCK after a stop: stale={stale}");
    let second = open_browser(&vm, &id, display, "browser-2");
    exec(&vm, &["systemctl", "stop", &second]).must("stop the second browser");
    stop(&vm, &id).await;
}
