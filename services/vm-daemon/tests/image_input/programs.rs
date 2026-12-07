//! Proofs of the background-program sandbox on the built image. The VMs run the tcp transport,
//! where the daemon refuses `start_program`, and a container has no vsock. So the units here are
//! the exact `systemd-run` lines the daemon generates for the vsock transport, run as root in the
//! VM, and the daemon's own `list_programs`, `program_logs` and `stop_program` act on them.

use std::sync::Arc;

use serde_json::Value;
use vm_daemon::desktop::{program_unit_name, DesktopConfig, DesktopManager};
use vm_daemon::host::{Cmd, FakeHost};
use vm_daemon::transport::Transport;

use super::keys::{signed_request, trust_guard};
use super::*;

#[path = "programs_lifecycle.rs"]
mod lifecycle;
#[path = "programs_limits.rs"]
mod limits;

/// Answers one request per connection and records its first line.
const FAKE_PROXY: &str = r#"
import socket
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", 3128)); s.listen(16)
while True:
    c, _ = s.accept()
    first = c.recv(4096).split(b"\r\n")[0]
    with open("/run/fake-proxy.log", "ab") as f: f.write(first + b"\n")
    c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"); c.close()
"#;

const PORT_PROBE: &str = r#"
import errno, socket
def bind(family, addr, port):
    s = socket.socket(family)
    try:
        s.bind((addr, port)); print("bind", addr, port, "ok")
    except OSError as e:
        print("bind", addr, port, errno.errorcode[e.errno])
    finally:
        s.close()
for family, addr in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
    for port in (3128, 4230):
        bind(family, addr, port)
server = socket.socket(); server.bind(("127.0.0.1", 41100)); server.listen(1)
print("listen 41100 ok")
peer = socket.create_connection(("127.0.0.1", 41100)); server.accept()
print("loopback ok")
proxy = socket.create_connection(("127.0.0.1", 3128))
proxy.sendall(b"GET http://program.invalid/ HTTP/1.1\r\n\r\n")
print("proxy", proxy.recv(64).split(b"\r\n")[0].decode(), "from", proxy.getsockname()[1])
try:
    socket.socket(socket.AF_UNIX); print("af_unix ok")
except OSError as e:
    print("af_unix", errno.errorcode[e.errno])
a, b = socket.socketpair(); a.send(b"x"); print("socketpair", b.recv(1).decode())
"#;

/// What a program can see and do to the agent's other processes. `XVFB` is replaced by its pid.
/// A process that exits between the `/proc` listing and the read is skipped; any other read
/// error still fails the probe.
const NAMESPACE_PROBE: &str = r#"
import errno, os
xvfb = XVFB
for p in sorted(os.listdir("/proc")):
    if p.isdigit():
        try:
            print("proc", p, open(f"/proc/{p}/comm").read().strip(), os.stat(f"/proc/{p}").st_uid)
        except (FileNotFoundError, ProcessLookupError):
            pass
for line in open("/proc/self/status"):
    if line.startswith(("Uid", "Cap", "NoNewPrivs", "Seccomp:")):
        print(" ".join(line.split()))
try:
    open(f"/proc/{xvfb}/mem", "r+b"); print("mem open")
except OSError as e:
    print("mem", errno.errorcode[e.errno])
try:
    os.kill(xvfb, 0); print("kill ok")
except OSError as e:
    print("kill", errno.errorcode[e.errno])
try:
    open("/proc/sys/net/ipv4/ip_unprivileged_port_start", "w"); print("sysctl open")
except OSError as e:
    print("sysctl", errno.errorcode[e.errno])
"#;

/// The agent's Xvfb, run through the host's `/proc`.
const FIND_XVFB: &str = r#"for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = Xvfb ] && [ "$(stat -c %u $p)" = "$(id -u)" ] && basename $p; done; true"#;

/// Counts the processes that are exactly `sleep 613`.
const COUNT_CHILDREN: &str = r"for p in /proc/[0-9]*; do tr '\0' ' ' <$p/cmdline 2>/dev/null | grep -qx 'sleep 613 ' && echo x; done | wc -l";

/// The proof that a program is shut off from the agent's other processes.
pub(super) fn assert_namespace_probe(log: &str, xvfb: &str, uid: &str) {
    for line in [
        "CapInh: 0000000000000000",
        "CapPrm: 0000000000000000",
        "CapEff: 0000000000000000",
        "CapBnd: 0000000000000000",
        "CapAmb: 0000000000000000",
        "NoNewPrivs: 1",
        "mem ENOENT",
        "kill ESRCH",
        "sysctl EACCES",
    ] {
        assert!(log.contains(line), "missing {line}\n{log}");
    }
    assert!(
        log.contains(&format!("Uid: {uid} {uid} {uid} {uid}")),
        "{log}"
    );
    let procs: Vec<&str> = log.lines().filter(|l| l.starts_with("proc ")).collect();
    assert!(!procs.is_empty(), "{log}");
    for proc in procs {
        let words: Vec<&str> = proc.split(' ').collect();
        assert_ne!(words[1], xvfb, "{log}");
        assert_eq!(words[3], uid, "only the program's own processes: {log}");
        for other in ["Xvfb", "chromium", "x11vnc", "dbus-daemon", "unshare"] {
            assert_ne!(words[2], other, "{log}");
        }
    }
}

fn vsock_manager() -> DesktopManager {
    let cfg = DesktopConfig {
        transport: Transport::Vsock,
        ..DesktopConfig::default()
    };
    DesktopManager::new(Arc::new(FakeHost::new()), cfg)
}

fn run_cmd(vm: &Vm, cmd: &Cmd) -> Out {
    let mut args = vec![cmd.program.as_str()];
    args.extend(cmd.args.iter().map(String::as_str));
    exec(vm, &args)
}

/// Starts a program exactly as the daemon would on vsock; returns its unit.
fn start_program(vm: &Vm, id: &str, name: &str, command: &str) -> String {
    let lower = id.to_ascii_lowercase();
    let m = vsock_manager();
    let unit = program_unit_name(&lower, "00112233aabbccdd", name);
    run_cmd(vm, &m.agent_slice_limits(&lower)).must("set-property on the agent slice");
    run_cmd(vm, &m.program_slice_limits(&lower)).must("set-property on the programs slice");
    run_cmd(vm, &m.program_unit(&lower, &unit, name, command, false)).must("systemd-run");
    format!("{unit}.service")
}

fn sub_state(vm: &Vm, unit: &str) -> String {
    show(vm, unit, "SubState")
}

/// Waits until the program has ended and returns its log.
fn log_when_finished(vm: &Vm, id: &str, unit: &str, name: &str) -> String {
    wait_until("the program to end", || sub_state(vm, unit) != "running");
    let home = user_of(id);
    sh(vm, &format!("cat /home/{home}/.magnet-programs/{name}.log")).must("read the program log")
}

fn python(script: &str) -> String {
    format!("python3 -u -c '{script}'")
}

async fn input(
    vm: &Vm,
    id: &str,
    display: i32,
    kind: &str,
    args: &[&str],
) -> Result<Vec<u8>, Status> {
    trust_guard(vm).await;
    let did = format!("dec-{}", new_agent());
    let request = signed_request(id, display, kind, args, &did);
    let out = client(vm, Who::Runtime).await?.agent_input(request).await?;
    Ok(out.into_inner().result)
}

async fn x_desktop(vm: &Vm, id: &str) -> i32 {
    let display = next_display();
    ensure_on(vm, id, false, display).await;
    wait_until("the X server to answer", || {
        as_agent_x(vm, id, display, "xdotool getmouselocation").ok()
    });
    display
}

#[tokio::test]
async fn the_daemon_sets_the_port_floor_and_a_program_binds_and_connects_as_allowed() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let floor = sh(&vm, "cat /proc/sys/net/ipv4/ip_unprivileged_port_start");
    assert_eq!(floor.must("read the sysctl"), "41000");
    let range = sh(&vm, "cat /proc/sys/net/ipv4/ip_local_port_range").must("read the sysctl");
    assert_eq!(
        range.split_whitespace().collect::<Vec<_>>(),
        ["49000", "60999"]
    );

    let proxy = [
        "systemd-run",
        "--unit=fake-proxy",
        "--quiet",
        "python3",
        "-c",
        FAKE_PROXY,
    ];
    exec(&vm, &proxy).must("start the fake proxy");
    wait_until("the fake proxy", || {
        sh(
            &vm,
            "python3 -c 'import socket; socket.create_connection((\"127.0.0.1\", 3128))'",
        )
        .ok()
    });

    let id = new_agent();
    x_desktop(&vm, &id).await;
    let unit = start_program(&vm, &id, "ports", &python(PORT_PROBE));
    let log = log_when_finished(&vm, &id, &unit, "ports");
    eprintln!("PORT PROOF\n{log}");
    // bind(2) answers EACCES for a port below the floor.
    for line in [
        "bind 127.0.0.1 3128 EACCES",
        "bind 127.0.0.1 4230 EACCES",
        "bind ::1 3128 EACCES",
        "bind ::1 4230 EACCES",
        "listen 41100 ok",
        "loopback ok",
        "af_unix EAFNOSUPPORT",
        "socketpair x",
    ] {
        assert!(log.contains(line), "missing {line}\n{log}");
    }
    let from = log
        .lines()
        .find(|l| l.starts_with("proxy HTTP/1.1 200 OK from "));
    let port: u16 = from
        .unwrap_or_else(|| panic!("no proxy line\n{log}"))
        .rsplit(' ')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    assert!(port >= 49_000, "an ephemeral source port: {port}");
    assert_eq!(
        sub_state(&vm, &unit),
        "exited",
        "kept loaded after a clean exit"
    );

    // Chromium's proxy connection, from a unit with the desktop's vsock sandbox.
    let m = vsock_manager();
    let lower = id.to_ascii_lowercase();
    let chromium = "timeout 45 chromium --headless=new --no-sandbox --disable-gpu --no-first-run \
        --disable-dev-shm-usage --user-data-dir=$HOME/.proof-profile \
        --proxy-server=http://127.0.0.1:3128 http://chromium-proof.invalid/ ; true";
    let unit = format!("magnet-exec-{lower}-proof");
    let exec_unit = m.exec_unit(&lower, &unit, 1, chromium, 60, false);
    run_cmd(&vm, &exec_unit);
    let seen = sh(&vm, "cat /run/fake-proxy.log").must("read the proxy log");
    eprintln!("PROXY LOG\n{seen}");
    assert!(seen.contains("program.invalid"), "{seen}");
    assert!(seen.contains("chromium-proof.invalid"), "{seen}");
    exec(&vm, &["systemctl", "stop", "fake-proxy"]).must("stop the fake proxy");
    stop(&vm, &id).await;
}

#[tokio::test]
async fn a_program_with_a_copied_cookie_cannot_reach_x_while_exec_and_xdotool_still_can() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    let display = x_desktop(&vm, &id).await;
    let user = user_of(&id);
    let run_dir = format!("/run/magnet/{user}");
    let copy = format!("cp {run_dir}/Xauthority $HOME/copied && chmod 600 $HOME/copied");
    as_agent(&vm, &id, &copy).must("copy the cookie");
    // The copied cookie is good: the same client works outside a program unit.
    let control =
        format!("DISPLAY=:{display} XAUTHORITY=/home/{user}/copied xdotool getmouselocation");
    as_agent(&vm, &id, &control).must("the copied cookie works outside a program");

    let script = format!(
        "export XAUTHORITY=$HOME/copied; echo DISPLAY=[$DISPLAY]; \
         DISPLAY=:{display} xdotool getmouselocation; echo unix_rc=$?; \
         DISPLAY=localhost:{display} xdotool getmouselocation; echo tcp_rc=$?; \
         cat {run_dir}/Xauthority >/dev/null; echo cookie_rc=$?; ls {run_dir}/; echo run_dir_rc=$?"
    );
    let unit = start_program(&vm, &id, "x-proof", &script);
    let log = log_when_finished(&vm, &id, &unit, "x-proof");
    eprintln!("X PROOF\n{log}");
    assert!(log.contains("DISPLAY=[]"), "{log}");
    assert!(!log.contains("x:"), "a program reached X:\n{log}");
    for rc in ["unix_rc=0", "tcp_rc=0", "cookie_rc=0", "run_dir_rc=0"] {
        assert!(!log.contains(rc), "{rc}\n{log}");
    }

    let xvfb = as_agent(&vm, &id, FIND_XVFB).must("find Xvfb");
    let uid = exec(&vm, &["id", "-u", &user]).must("id -u");
    let probe = python(&NAMESPACE_PROBE.replace("XVFB", &xvfb));
    let unit = start_program(&vm, &id, "ns-proof", &probe);
    let report = log_when_finished(&vm, &id, &unit, "ns-proof");
    eprintln!("NAMESPACE PROOF (Xvfb {xvfb})\n{report}");
    assert_namespace_probe(&report, &xvfb, &uid);
    assert_eq!(sub_state(&vm, &unit), "exited");

    let out = input(&vm, &id, display, "exec", &["id -u", "10"])
        .await
        .unwrap();
    let out: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(out["exit_code"], 0, "{out}");
    input(&vm, &id, display, "move", &["120", "130"])
        .await
        .unwrap();
    let pointer =
        as_agent_x(&vm, &id, display, "xdotool getmouselocation").must("read the pointer");
    assert!(pointer.starts_with("x:120 y:130"), "{pointer}");
    stop(&vm, &id).await;
}

#[tokio::test]
async fn the_daemon_lists_reads_and_stops_a_program_during_takeover_and_with_no_desktop() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    let lower = id.to_ascii_lowercase();
    let display = x_desktop(&vm, &id).await;
    let command = "X=expanded; echo ${X} $X; sleep 613 & sleep 613 & wait";
    let unit = start_program(&vm, &id, "web", command);
    wait_until("the program's log", || {
        sh(
            &vm,
            &format!(
                "grep -q 'expanded expanded' /home/{}/.magnet-programs/web.log",
                user_of(&id)
            ),
        )
        .ok()
    });

    let children = sh(&vm, COUNT_CHILDREN);
    assert_eq!(
        children.must("count the children"),
        "2",
        "a program with children runs"
    );
    let cgroup = show(&vm, &unit, "ControlGroup");
    let parent = format!("/magnet_agent_{lower}.slice/magnet_agent_{lower}-programs.slice/");
    assert!(cgroup.contains(&parent), "{cgroup}");
    let slice = format!("magnet_agent_{lower}-programs.slice");
    assert_eq!(show(&vm, &slice, "MemoryMax"), (768_u64 << 20).to_string());
    assert_eq!(show(&vm, &slice, "MemorySwapMax"), "0");
    let desktop = unit_of(&id);
    assert_eq!(
        show(&vm, &desktop, "MemoryMax"),
        (2_u64 << 30).to_string(),
        "unchanged"
    );
    assert_eq!(show(&vm, &desktop, "TasksMax"), "512", "unchanged");
    let agent_slice = format!("magnet_agent_{lower}.slice");
    assert_eq!(
        show(&vm, &agent_slice, "TasksMax"),
        "1024",
        "twice the unit cap"
    );

    let refused = input(&vm, &id, display, "start_program", &["other", "true"]).await;
    let refused = refused.expect_err("the tcp transport refuses start_program");
    assert_eq!(refused.code(), Code::Internal, "{refused}");

    stop(&vm, &id).await;
    set_control(&vm, &id, true).await;
    let listed = input(&vm, &id, 0, "list_programs", &[]).await.unwrap();
    let listed: Value = serde_json::from_slice(&listed).unwrap();
    let expected = serde_json::json!({"programs": [{"name": "web", "state": "running"}]});
    assert_eq!(listed, expected, "it outlived the desktop");
    let logs = input(&vm, &id, 0, "program_logs", &["web", "10"])
        .await
        .unwrap();
    let logs: Value = serde_json::from_slice(&logs).unwrap();
    assert_eq!(logs["lines"][0], "expanded expanded", "{logs}");

    let bad = input(&vm, &id, 0, "stop_program", &["no-such"]).await;
    assert_eq!(bad.expect_err("unknown name").code(), Code::InvalidArgument);
    input(&vm, &id, 0, "stop_program", &["web"]).await.unwrap();
    wait_until("the unit to go", || sub_state(&vm, &unit) != "running");
    let left = sh(&vm, COUNT_CHILDREN);
    assert_eq!(
        left.must("count the children"),
        "0",
        "stop_program left children"
    );
    let listed = input(&vm, &id, 0, "list_programs", &[]).await.unwrap();
    assert_eq!(String::from_utf8(listed).unwrap(), r#"{"programs":[]}"#);
    set_control(&vm, &id, false).await;
}
