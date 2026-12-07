//! Proofs on the built image of the `exec` options: a working directory, the network and file
//! rules of safe and registries units, and the verify user. The VMs run the tcp transport, where
//! the daemon refuses registries. So the units of those rules are the `systemd-run` lines the
//! daemon generates, run as root in the VM; the signed inputs go through the daemon itself.
//!
//! An overlay over the home filesystem and a named network namespace need kernel features and
//! privileges a container may lack: the tests that need one probe for it first and skip without.

use std::sync::Arc;

use serde_json::{json, Value};
use vm_daemon::desktop::{DesktopConfig, DesktopManager, ExecMode, ExecOpts};
use vm_daemon::host::{Cmd, FakeHost};
use vm_daemon::transport::Transport;

use super::keys::{signed_request, trust_guard};
use super::*;

/// The daemon's health port: it listens in the VM's own network namespace.
const HEALTH_PORT: &str = "4230";
/// The port of the listener in the throwaway network namespace; nothing else in the VM uses it.
const NETNS_PORT: &str = "3127";

/// Prints `if <name>` for every interface of its network namespace, then how a connect to
/// `127.0.0.1:PORT` ended. Reads `/proc/net/dev`: the unit's address families shut out netlink.
const NETWORK_PROBE: &str = r#"
import errno, socket
for line in open("/proc/net/dev").read().splitlines()[2:]:
    print("if", line.split(":")[0].strip())
try:
    socket.create_connection(("127.0.0.1", PORT), 2); print("connect ok")
except OSError as e:
    print("connect", errno.errorcode.get(e.errno, "failed"))
"#;

/// Answers every connection to `127.0.0.1:PORT` with `netns-hello`.
const NETNS_LISTENER: &str = r#"
import socket
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", PORT)); s.listen(16)
while True:
    c, _ = s.accept(); c.sendall(b"netns-hello"); c.close()
"#;

/// Prints what `127.0.0.1:PORT` answers; fails when nothing listens there.
const NETNS_CLIENT: &str = r#"
import socket
print(socket.create_connection(("127.0.0.1", PORT), 2).recv(64).decode())
"#;

/// Mounts and unmounts a throwaway overlay, mounted under `/run`, whose layers are on the home
/// filesystem as a safe run's are, and removes it all. Exits 0 when the mount worked. `ID` is
/// replaced by a name of the test's own.
const OVERLAY_PROBE: &str = "d=/home/.magnet-probe-ID m=/run/magnet-probe-ID; \
    mkdir -p $d/lower $d/upper $d/work $m && \
    mount -t overlay overlay -o lowerdir=$d/lower,upperdir=$d/upper,workdir=$d/work,nosuid,nodev $m; \
    rc=$?; [ $rc -eq 0 ] && umount $m; rm -rf --one-file-system $d; rmdir $m; exit $rc";

/// Prints the names of the processes the unit sees, whether the agent's run directory (the
/// X cookie and socket) can be listed or read, and what a `ptrace(PTRACE_TRACEME)` call returns:
/// 0 means it was allowed. `RUN` is replaced by the agent's run directory. A process that exits
/// between the `/proc` listing and the read is skipped; any other read error still fails the probe.
const FENCE_PROBE: &str = r#"
import ctypes, errno, os
def comm(pid):
    try:
        with open("/proc/%s/comm" % pid) as f:
            return f.read().strip()
    except (FileNotFoundError, ProcessLookupError):
        return None
print("procs", ",".join(sorted({c for c in (comm(p) for p in os.listdir("/proc") if p.isdigit()) if c})))
try:
    print("rundir", os.listdir("RUN"))
except OSError as e:
    print("rundir", errno.errorcode.get(e.errno, "failed"))
libc = ctypes.CDLL(None, use_errno=True)
r = libc.ptrace(0, 0, 0, 0)
print("ptrace", r, errno.errorcode.get(ctypes.get_errno(), "none"))
"#;

/// A manager that only builds the unit command lines of a daemon on `transport`.
pub(super) fn manager(transport: Transport) -> DesktopManager {
    let cfg = DesktopConfig {
        transport,
        ..DesktopConfig::default()
    };
    DesktopManager::new(Arc::new(FakeHost::new()), cfg)
}

/// Runs `cmd` as root in the VM.
pub(super) fn run_cmd(vm: &Vm, cmd: &Cmd) -> Out {
    let mut args = vec![cmd.program.as_str()];
    args.extend(cmd.args.iter().map(String::as_str));
    exec(vm, &args)
}

/// The agent's home in the VM.
pub(super) fn home_of(id: &str) -> String {
    format!("/home/{}", user_of(id))
}

/// A signed `AgentInput` as the Computer Runtime; returns its result.
pub(super) async fn input(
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

/// Starts the agent's desktop and waits until its X server answers; returns the display.
pub(super) async fn x_desktop(vm: &Vm, id: &str) -> i32 {
    let display = next_display();
    ensure_on(vm, id, false, display).await;
    wait_until("the X server to answer", || {
        as_agent_x(vm, id, display, "xdotool getmouselocation").ok()
    });
    display
}

/// The shell command that runs the Python `script`, which holds no single quote.
fn python(script: &str) -> String {
    format!("python3 -u -c '{script}'")
}

/// Runs `command` in the `exec` unit `m` generates for the agent with `opts`, as root in the VM,
/// after the slice cap the daemon sets first. `name` makes the unit's name unique.
fn run_exec(
    vm: &Vm,
    m: &DesktopManager,
    id: &str,
    name: &str,
    command: &str,
    opts: &ExecOpts,
) -> Out {
    let lower = id.to_ascii_lowercase();
    run_cmd(vm, &m.agent_slice_limits(&lower)).must("set-property on the agent slice");
    let unit = format!("magnet-exec-{lower}-{name}");
    run_cmd(
        vm,
        &m.exec_unit_with(&lower, &unit, 1, command, 30, false, opts),
    )
}

/// The file rules of a registries unit for `folder` in `home`, without its network namespace.
fn layering(home: &str, folder: &str) -> ExecOpts {
    let props = vec![
        format!("ReadOnlyPaths={home}"),
        format!("ReadWritePaths={home}/{folder}"),
        format!("ReadOnlyPaths=-{home}/{folder}/.git"),
    ];
    ExecOpts {
        working_dir: None,
        mode: ExecMode::Registries(props),
        unattended: false,
    }
}

/// Whether `path` exists in the VM.
fn exists(vm: &Vm, path: &str) -> bool {
    exec(vm, &["test", "-e", path]).ok()
}

/// A signed `exec` with only a `cwd` runs in that folder, and one that names a missing folder
/// fails and its command does not run.
#[tokio::test]
async fn an_exec_with_a_cwd_runs_in_that_folder_and_a_missing_folder_runs_nothing() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    let display = x_desktop(&vm, &id).await;
    let home = home_of(&id);
    as_agent(&vm, &id, &format!("mkdir -p {home}/proj/sub")).must("make the folder");

    let there = ["pwd", "10", "proj/sub", "", ""];
    let out = input(&vm, &id, display, "exec", &there).await.unwrap();
    let out: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(out["exit_code"], 0, "{out}");
    let printed = out["stdout"].as_str().map(str::trim);
    assert_eq!(printed, Some(format!("{home}/proj/sub").as_str()), "{out}");

    let ran = format!("{home}/ran-in-missing");
    let command = format!("touch {ran}");
    let missing = [command.as_str(), "10", "no-such", "", ""];
    match input(&vm, &id, display, "exec", &missing).await {
        Ok(out) => {
            let out: Value = serde_json::from_slice(&out).unwrap();
            assert_ne!(out["exit_code"], 0, "a missing folder must fail: {out}");
        }
        Err(refused) => eprintln!("the missing folder was refused: {refused}"),
    }
    assert!(!exists(&vm, &ran), "the command ran without its folder");
    stop(&vm, &id).await;
}

/// A unit with the properties of a safe run has only `lo` and cannot connect to a port that
/// listens in the VM's own network namespace.
#[tokio::test]
async fn a_safe_unit_has_only_loopback_and_cannot_connect_to_the_vms_own_namespace() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    ensure(&vm, &id, false).await;
    let probe = python(&NETWORK_PROBE.replace("PORT", HEALTH_PORT));
    let outside = sh(&vm, &probe).must("probe the VM's own namespace");
    assert!(outside.contains("connect ok"), "{outside}");

    // A safe run's home is what its own properties bind: without them the unit starts in `/`.
    let opts = ExecOpts {
        working_dir: Some("/".into()),
        mode: ExecMode::Safe(Vec::new()),
        unattended: false,
    };
    let m = manager(Transport::Vsock);
    let inside = run_exec(&vm, &m, &id, "netproof", &probe, &opts).must("the safe unit");
    eprintln!("PRIVATE NETWORK PROOF\n{inside}");
    let links: Vec<&str> = inside.lines().filter(|l| l.starts_with("if ")).collect();
    assert_eq!(links, ["if lo"], "{inside}");
    assert!(inside.contains("connect "), "{inside}");
    assert!(!inside.contains("connect ok"), "{inside}");
    stop(&vm, &id).await;
}

/// With the home read-only, the folder writable and its `.git` read-only, a unit writes only
/// into the folder outside `.git`; a folder without `.git` still starts.
#[tokio::test]
async fn a_read_only_home_leaves_only_the_folder_writable_and_its_git_read_only() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    ensure(&vm, &id, false).await;
    let home = home_of(&id);
    let folders = format!("mkdir -p {home}/repo/.git {home}/bare");
    as_agent(&vm, &id, &folders).must("make the folders");

    let m = manager(Transport::Tcp);
    let writes = "echo a > repo/x && echo x-ok; echo b > y || echo y-denied; \
                  echo c > repo/.git/z || echo git-denied";
    let out = run_exec(&vm, &m, &id, "layers", writes, &layering(&home, "repo"));
    let out = out.must("the unit with a .git");
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines, ["x-ok", "y-denied", "git-denied"], "{out}");
    assert!(exists(&vm, &format!("{home}/repo/x")));
    assert!(!exists(&vm, &format!("{home}/y")), "the home was written");
    assert!(!exists(&vm, &format!("{home}/repo/.git/z")), ".git written");

    let write = "echo a > bare/x && echo x-ok";
    let out = run_exec(&vm, &m, &id, "bare", write, &layering(&home, "bare"));
    assert_eq!(out.must("the unit without a .git"), "x-ok");
    stop(&vm, &id).await;
}

/// A unit of the verify user with `ProtectHome=tmpfs` sees no home and cannot read an agent's file.
#[tokio::test]
async fn a_unit_of_the_verify_user_cannot_see_or_read_an_agents_home() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    ensure(&vm, &id, false).await;
    let secret = format!("{}/secret", home_of(&id));
    as_agent(&vm, &id, &format!("echo top-secret > {secret}")).must("write the file");
    assert_eq!(sh(&vm, &format!("cat {secret}")).must("root"), "top-secret");

    let unit = format!("--unit=verify-user-proof-{}", id.to_ascii_lowercase());
    let script = format!("ls -A /home; cat {secret} || echo denied");
    let as_verify = ["--uid=magnet-verify", "--gid=magnet-verify"];
    let waited = ["--collect", "--quiet", "--wait", "--pipe"];
    let sandbox = ["--property", "ProtectHome=tmpfs", "--", "/bin/sh", "-c"];
    let mut line = vec!["systemd-run", unit.as_str()];
    line.extend(as_verify.iter().chain(&waited).chain(&sandbox));
    line.push(&script);
    let out = exec(&vm, &line).must("the verify user's unit");
    assert_eq!(out, "denied", "the unit saw a home or read the file");
    stop(&vm, &id).await;
}

/// On the tcp transport the daemon refuses a signed `exec` with `net: registries`: the command
/// does not run and no namespace is made.
#[tokio::test]
async fn an_exec_with_registries_is_refused_on_tcp_and_nothing_runs() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    let display = x_desktop(&vm, &id).await;
    let home = home_of(&id);
    as_agent(&vm, &id, &format!("mkdir -p {home}/proj")).must("make the folder");

    let command = format!("touch {home}/proj/ran");
    let args = [command.as_str(), "10", "proj", "", "registries"];
    let refused = input(&vm, &id, display, "exec", &args).await;
    let refused = refused.expect_err("the tcp transport refuses registries");
    assert_eq!(refused.code(), Code::Internal, "{refused}");
    assert!(!exists(&vm, &format!("{home}/proj/ran")), "the command ran");
    let netns = format!("/run/netns/magnet-reg-{}", id.to_ascii_lowercase());
    assert!(!exists(&vm, &netns), "a namespace was made");
    stop(&vm, &id).await;
}

/// A signed safe `exec` that writes and deletes files in its folder leaves the folder as it was
/// and reports both paths. Skipped where the VM cannot mount an overlay on its home filesystem.
#[tokio::test]
async fn a_safe_exec_leaves_the_folder_unchanged_and_reports_what_it_discarded() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    let probe = sh(&vm, &OVERLAY_PROBE.replace("ID", &id.to_ascii_lowercase()));
    if !probe.ok() {
        let why = probe.text();
        eprintln!("skipped: the VM cannot mount an overlay on its home filesystem: {why}");
        return;
    }
    let display = x_desktop(&vm, &id).await;
    let home = home_of(&id);
    let seed = format!("mkdir -p {home}/proj && echo kept > {home}/proj/keep");
    as_agent(&vm, &id, &seed).must("make the folder");

    let args = ["echo new > made && rm keep", "20", "proj", "true", ""];
    let out = input(&vm, &id, display, "exec", &args).await;
    let out = out.unwrap_or_else(|e| panic!("the safe exec failed: {e}"));
    let out: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(out["exit_code"], 0, "{out}");
    let discarded = json!({"paths": ["keep (deleted)", "made"], "truncated": false});
    assert_eq!(out["discarded_writes"], discarded, "{out}");
    let kept = sh(&vm, &format!("cat {home}/proj/keep")).must("read the kept file");
    assert_eq!(kept, "kept", "the delete reached the folder");
    assert!(!exists(&vm, &format!("{home}/proj/made")), "a write stayed");
    stop(&vm, &id).await;
}

/// A listener bound in a named network namespace answers a unit with `NetworkNamespacePath=`
/// and nothing in the VM's own namespace. Skipped where the VM cannot make a network namespace.
#[tokio::test]
async fn a_listener_in_a_named_namespace_is_reached_only_from_a_unit_in_that_namespace() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    let netns = format!("magnet-probe-{}", id.to_ascii_lowercase());
    let probe = exec(&vm, &["ip", "netns", "add", &netns]);
    if !probe.ok() {
        let why = probe.text();
        eprintln!("skipped: the VM cannot make a network namespace: {why}");
        return;
    }
    exec(&vm, &["ip", "-n", &netns, "link", "set", "lo", "up"]).must("bring lo up");
    ensure(&vm, &id, false).await;

    let listener = format!("netns-listener-{}", id.to_ascii_lowercase());
    let unit = format!("--unit={listener}");
    let script = NETNS_LISTENER.replace("PORT", NETNS_PORT);
    let in_netns = ["ip", "netns", "exec", netns.as_str()];
    let mut start = vec!["systemd-run", unit.as_str(), "--quiet"];
    start.extend(in_netns.iter().chain(&["python3", "-c", script.as_str()]));
    exec(&vm, &start).must("start the listener");
    let client = python(&NETNS_CLIENT.replace("PORT", NETNS_PORT));
    let mut reach = in_netns.to_vec();
    reach.extend(["sh", "-c", client.as_str()]);
    wait_until("the listener", || exec(&vm, &reach).ok());

    let opts = ExecOpts {
        working_dir: None,
        mode: ExecMode::Registries(vec![format!("NetworkNamespacePath=/run/netns/{netns}")]),
        unattended: false,
    };
    let m = manager(Transport::Vsock);
    let inside = run_exec(&vm, &m, &id, "netns", &client, &opts);
    assert_eq!(inside.must("the unit in the namespace"), "netns-hello");
    let outside = sh(&vm, &client);
    let reached = outside.text();
    assert!(
        !outside.ok(),
        "the VM's own namespace reached it: {reached}"
    );

    exec(&vm, &["systemctl", "stop", &listener]).must("stop the listener");
    exec(&vm, &["ip", "netns", "delete", &netns]).must("delete the namespace");
    stop(&vm, &id).await;
}

/// An unattended `exec` (#860 F3, infosec M1) sees none of the desktop's processes (its own PID
/// namespace and `/proc`, so `/proc/<pid>/root` of the Xvfb and the window manager is out of
/// reach), cannot list the run directory with the cookie, and `ptrace` is refused. An attended
/// `exec` of the same agent still sees the desktop's processes. Run on the tcp transport, which
/// the VMs use, and on vsock.
#[tokio::test]
async fn an_unattended_exec_cannot_see_the_desktops_processes_or_ptrace_them() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    let display = x_desktop(&vm, &id).await;
    let run_dir = format!("/run/magnet/{}", user_of(&id));
    let probe = python(&FENCE_PROBE.replace("RUN", &run_dir));
    let attended = ExecOpts::default();
    let seen = run_exec(
        &vm,
        &manager(Transport::Tcp),
        &id,
        "fence-open",
        &probe,
        &attended,
    )
    .must("the attended unit");
    assert!(
        seen.contains("Xvfb"),
        "the control run must see the desktop: {seen}"
    );

    for (transport, name) in [
        (Transport::Tcp, "fence-tcp"),
        (Transport::Vsock, "fence-vsock"),
    ] {
        let opts = ExecOpts {
            unattended: true,
            ..ExecOpts::default()
        };
        let out = run_exec(&vm, &manager(transport), &id, name, &probe, &opts)
            .must("the unattended unit");
        eprintln!("FENCE PROBE {name} (display {display})\n{out}");
        let procs = out
            .lines()
            .find(|l| l.starts_with("procs "))
            .expect("procs line");
        for hidden in ["Xvfb", "xfwm4"] {
            assert!(!procs.contains(hidden), "{hidden} visible: {out}");
        }
        assert!(
            !out.contains("rundir ["),
            "the run directory was listed: {out}"
        );
        assert!(
            out.contains("ptrace -1 EPERM"),
            "ptrace was not refused: {out}"
        );
    }
    stop(&vm, &id).await;
}
