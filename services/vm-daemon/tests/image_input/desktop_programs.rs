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
    let slice = m.program_slice_limits(&lower);
    let unit_cmd = m.program_unit_on(
        &lower,
        &unit,
        name,
        command,
        false,
        Screen::Desktop(display),
    );
    for cmd in [slice, unit_cmd] {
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

    let window =
        "xterm -e sleep 30 & timeout 20 xdotool search --sync --onlyvisible --class xterm \
        >/dev/null; echo window_rc=$?; kill %1";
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
