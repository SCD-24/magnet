//! Real-container tests of the agent VM image (#191).
//!
//! These drive a booted `deploy/docker/agent-vm.Dockerfile` image the way the Computer Runtime
//! does: over the daemon's mTLS `vmdaemon.v1.Desktop` gRPC API (port 4231), then inspect the VM
//! with `<engine> exec`. `scripts/agent-vm-test.sh` builds the image, boots three privileged
//! systemd containers (SHARED, ISOLATED and FLIP, see below), mints throwaway certificates and
//! runs this file with the environment documented there.
//!
//! The tests are gated on `AGENT_VM_IMAGE`: without it they print a note and pass, so
//! `cargo test` stays usable without a container engine. CI sets `REQUIRE_AGENT_VM_IMAGE=1`, which
//! turns a missing image into a failure instead of a silent skip.
//!
//! In-VM checks run *inside the agent's desktop unit*: [`in_unit`] enters the mount namespace of
//! the unit's main process (so `PrivateTmp`, `ProtectHome` and `ReadWritePaths` apply) and drops to
//! that process's exact uid, gid and supplementary groups with `setpriv`. Writing the `/shared`
//! files from the unit is the approximation used for "Chromium downloads into `/shared`": the
//! permission path is the same (uid, groups, umask `0077`, mount namespace), without driving the
//! browser UI.
//!
//! VMs, because `/shared` is per-VM state and some tests change it:
//! - SHARED: a `VM_KIND_SHARED` VM; every agent is in group `shared`.
//! - ISOLATED: a `VM_KIND_ISOLATED` VM that never enables sharing; it must have no `/shared`.
//! - FLIP: an isolated VM whose single test toggles `shared_enabled`.

#![allow(clippy::too_many_lines, clippy::result_large_err)]

use std::collections::BTreeSet;
use std::process::Command;
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use guard_proto::computer::v1::VmKind as PbKind;
use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::{
    AgentInputRequest, EnsureDesktopRequest, EnsureDesktopResponse, SetControlRequest,
    StopDesktopRequest,
};
use service_kit::mtls::MtlsConfig;
use tonic::transport::Channel;
use tonic::{Code, Status};

const ALPHABET: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// Lowest uid the daemon gives an agent.
const MIN_AGENT_UID: u32 = 20_000;

// --- environment and skipping ------------------------------------------------------------------

#[derive(Clone, Copy)]
enum Role {
    Shared,
    Isolated,
    Flip,
}

impl Role {
    fn key(self) -> &'static str {
        match self {
            Self::Shared => "SHARED",
            Self::Isolated => "ISOLATED",
            Self::Flip => "FLIP",
        }
    }

    fn kind(self) -> PbKind {
        match self {
            Self::Shared => PbKind::Shared,
            Self::Isolated | Self::Flip => PbKind::Isolated,
        }
    }
}

#[derive(Clone, Copy)]
enum Who {
    /// `spiffe://magnet.local/computer-runtime`, the only permitted caller.
    Runtime,
    /// A valid certificate of another workload (`/platform-api`).
    OtherWorkload,
    /// `/computer-runtime`, but issued by a CA the daemon does not trust.
    UntrustedCa,
}

struct Vm {
    container: String,
    grpc: String,
    role: Role,
}

fn var(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|v| !v.is_empty())
}

/// The VM of `role`, or `None` (with a note) when the suite is not enabled.
fn vm(role: Role) -> Option<Vm> {
    if var("AGENT_VM_IMAGE").is_none() {
        assert!(
            var("REQUIRE_AGENT_VM_IMAGE").as_deref() != Some("1"),
            "REQUIRE_AGENT_VM_IMAGE=1 but AGENT_VM_IMAGE is not set: run scripts/agent-vm-test.sh"
        );
        eprintln!("skipped: AGENT_VM_IMAGE is not set (run scripts/agent-vm-test.sh)");
        return None;
    }
    let need = |suffix: &str| {
        let key = format!("AGENT_VM_{}_{suffix}", role.key());
        var(&key).unwrap_or_else(|| panic!("{key} is not set: run scripts/agent-vm-test.sh"))
    };
    Some(Vm {
        container: need("CONTAINER"),
        grpc: need("GRPC"),
        role,
    })
}

// --- running things in the VM ------------------------------------------------------------------

struct Out {
    status: i32,
    stdout: String,
    stderr: String,
}

impl Out {
    fn ok(&self) -> bool {
        self.status == 0
    }

    fn text(&self) -> String {
        format!("{}{}", self.stdout, self.stderr)
    }

    /// Stdout of a command that must have succeeded.
    fn must(self, what: &str) -> String {
        assert!(
            self.ok(),
            "{what} failed ({}): {}",
            self.status,
            self.text()
        );
        self.stdout.trim().to_string()
    }
}

fn engine() -> Vec<String> {
    var("AGENT_VM_ENGINE")
        .unwrap_or_else(|| "docker".into())
        .split_whitespace()
        .map(str::to_string)
        .collect()
}

fn exec(vm: &Vm, args: &[&str]) -> Out {
    let engine = engine();
    let out = Command::new(&engine[0])
        .args(&engine[1..])
        .arg("exec")
        .arg(&vm.container)
        .args(args)
        .output()
        .expect("container engine runs");
    Out {
        status: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    }
}

/// `sh -c script` as root in the VM's root namespaces.
fn sh(vm: &Vm, script: &str) -> Out {
    exec(vm, &["sh", "-c", script])
}

/// `sh -c script` as the agent's Linux user in a fresh process (not inside its unit).
fn as_agent(vm: &Vm, id: &str, script: &str) -> Out {
    exec(
        vm,
        &["runuser", "-u", &user_of(id), "--", "sh", "-c", script],
    )
}

fn show(vm: &Vm, unit: &str, property: &str) -> String {
    exec(vm, &["systemctl", "show", "-p", property, "--value", unit]).must("systemctl show")
}

fn main_pid(vm: &Vm, id: &str) -> u32 {
    let pid: u32 = show(vm, &unit_of(id), "MainPID").parse().expect("MainPID");
    assert!(pid > 0, "the desktop unit of {id} is not running");
    pid
}

fn proc_status(vm: &Vm, pid: u32) -> String {
    sh(vm, &format!("cat /proc/{pid}/status")).must("read /proc status")
}

fn status_field<'a>(status: &'a str, name: &str) -> &'a str {
    status
        .lines()
        .find_map(|l| l.strip_prefix(name).and_then(|r| r.strip_prefix(':')))
        .unwrap_or_else(|| panic!("no {name} in /proc status"))
        .trim()
}

/// Runs `script` the way the agent's desktop processes see the VM: in the mount namespace of the
/// unit's main process, with that process's uid, gid, supplementary groups, `NoNewPrivs` and the
/// unit's `UMask=0077`.
fn in_unit(vm: &Vm, id: &str, script: &str) -> Out {
    let pid = main_pid(vm, id);
    let status = proc_status(vm, pid);
    let first = |name: &str| {
        status_field(&status, name)
            .split_whitespace()
            .next()
            .unwrap()
            .to_string()
    };
    let groups = status_field(&status, "Groups")
        .split_whitespace()
        .collect::<Vec<_>>();
    let groups = if groups.is_empty() {
        "--clear-groups".to_string()
    } else {
        format!("--groups={}", groups.join(","))
    };
    exec(
        vm,
        &[
            "nsenter",
            "-t",
            &pid.to_string(),
            "-m",
            "--",
            "setpriv",
            &format!("--reuid={}", first("Uid")),
            &format!("--regid={}", first("Gid")),
            &groups,
            "--no-new-privs",
            "--",
            "sh",
            "-c",
            &format!("umask 0077; {script}"),
        ],
    )
}

fn unit_of(id: &str) -> String {
    format!("magnet-desktop-{}.service", id.to_ascii_lowercase())
}

fn user_of(id: &str) -> String {
    format!("agent-{}", id.to_ascii_lowercase())
}

fn invocation(vm: &Vm, id: &str) -> String {
    show(vm, &unit_of(id), "InvocationID")
}

fn is_active(vm: &Vm, id: &str) -> bool {
    exec(vm, &["systemctl", "is-active", "--quiet", &unit_of(id)]).ok()
}

fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
    for _ in 0..80 {
        if cond() {
            return;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    panic!("timed out waiting for {what}");
}

// --- agents and the gRPC client ----------------------------------------------------------------

/// A fresh valid ULID (first character 0-7, Crockford base32), unique within the run.
fn new_agent() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let mut v = (nanos << 20) | u128::from(COUNTER.fetch_add(1, Ordering::Relaxed) & 0xF_FFFF);
    let mut chars = [b'0'; 26];
    for c in chars.iter_mut().rev() {
        *c = ALPHABET[(v & 31) as usize];
        v >>= 5;
    }
    String::from_utf8(chars.to_vec()).unwrap()
}

fn next_display() -> i32 {
    static DISPLAY: AtomicI32 = AtomicI32::new(10);
    DISPLAY.fetch_add(1, Ordering::Relaxed)
}

async fn client(vm: &Vm, who: Who) -> Result<DesktopClient<Channel>, Status> {
    let prefix = match who {
        Who::Runtime => "AGENT_VM_TEST",
        Who::OtherWorkload => "AGENT_VM_WRONG",
        Who::UntrustedCa => "AGENT_VM_ROGUE",
    };
    let tls = MtlsConfig::from_env(prefix).unwrap_or_else(|e| panic!("{e}"));
    let domain = var("AGENT_VM_TLS_DOMAIN").unwrap_or_else(|| "localhost".into());
    let channel = Channel::from_shared(format!("https://{}", vm.grpc))
        .unwrap()
        .tls_config(tls.client_tls(&domain))
        .unwrap()
        .timeout(Duration::from_secs(60))
        .connect()
        .await
        .map_err(|e| Status::unavailable(format!("connect: {e}")))?;
    Ok(DesktopClient::new(channel))
}

async fn try_ensure(
    vm: &Vm,
    who: Who,
    id: &str,
    kind: i32,
    shared_enabled: bool,
    display: i32,
) -> Result<EnsureDesktopResponse, Status> {
    let mut c = client(vm, who).await?;
    c.ensure_desktop(EnsureDesktopRequest {
        agent_id: id.to_string(),
        kind,
        shared_enabled,
        display,
    })
    .await
    .map(tonic::Response::into_inner)
}

/// `EnsureDesktop` as the Computer Runtime; waits until the VNC socket exists.
async fn ensure(vm: &Vm, id: &str, shared_enabled: bool) -> EnsureDesktopResponse {
    ensure_on(vm, id, shared_enabled, next_display()).await
}

async fn ensure_on(vm: &Vm, id: &str, shared_enabled: bool, display: i32) -> EnsureDesktopResponse {
    let r = try_ensure(
        vm,
        Who::Runtime,
        id,
        vm.role.kind() as i32,
        shared_enabled,
        display,
    )
    .await
    .unwrap_or_else(|e| panic!("EnsureDesktop({id}) failed: {e}"));
    let socket = r.vnc_socket.clone();
    wait_until("the VNC socket", || exec(vm, &["test", "-S", &socket]).ok());
    r
}

async fn stop(vm: &Vm, id: &str) {
    client(vm, Who::Runtime)
        .await
        .unwrap()
        .stop_desktop(StopDesktopRequest {
            agent_id: id.to_string(),
        })
        .await
        .unwrap_or_else(|e| panic!("StopDesktop({id}) failed: {e}"));
}

fn groups_of(vm: &Vm, user: &str) -> BTreeSet<String> {
    exec(vm, &["id", "-nG", user])
        .must("id -nG")
        .split_whitespace()
        .map(str::to_string)
        .collect()
}

fn read_write_paths(vm: &Vm, id: &str) -> String {
    show(vm, &unit_of(id), "ReadWritePaths")
}

fn shared_gid(vm: &Vm) -> String {
    sh(vm, "getent group shared | cut -d: -f3").must("getent group shared")
}

fn agent_users(vm: &Vm) -> Vec<String> {
    sh(vm, "getent passwd | cut -d: -f1 | grep '^agent-' || true")
        .must("getent passwd")
        .lines()
        .map(str::to_string)
        .collect()
}

// --- container tests ---------------------------------------------------------------------------

#[tokio::test]
async fn the_vm_listens_only_on_the_health_and_grpc_ports() {
    let Some(vm) = vm(Role::Shared) else { return };
    // Wait for the unit's own readiness: gRPC answers, so both listeners are up.
    ensure(&vm, &new_agent(), false).await;
    let listening = sh(
        &vm,
        "cat /proc/net/tcp /proc/net/tcp6 | awk 'NR>1 && $4==\"0A\" {print $2}'",
    )
    .must("read listening sockets");
    let ports: BTreeSet<u16> = listening
        .lines()
        .map(|l| u16::from_str_radix(l.rsplit(':').next().unwrap(), 16).unwrap())
        .collect();
    assert_eq!(
        ports,
        BTreeSet::from([4230, 4231]),
        "only the health and mTLS gRPC ports may listen (no VNC over TCP): {listening}"
    );
}

#[tokio::test]
async fn each_agent_gets_an_unprivileged_user_with_a_private_home() {
    let Some(vm) = vm(Role::Shared) else { return };
    let (a, b) = (new_agent(), new_agent());
    let info = ensure(&vm, &a, false).await;
    ensure(&vm, &b, false).await;
    let user = user_of(&a);
    assert_eq!(info.user, user);
    assert_eq!(info.vnc_socket, format!("/run/magnet/{user}/vnc.sock"));

    let uid_of = |u: &str| -> u32 { exec(&vm, &["id", "-u", u]).must("id -u").parse().unwrap() };
    let (ua, ub) = (uid_of(&user), uid_of(&user_of(&b)));
    assert!(ua >= MIN_AGENT_UID && ub >= MIN_AGENT_UID, "uids {ua} {ub}");
    assert_ne!(ua, ub, "every agent has its own uid");

    let home = format!("/home/{user}");
    assert_eq!(
        exec(&vm, &["stat", "-c", "%a %U:%G", &home]).must("stat home"),
        format!("700 {user}:{user}")
    );
    let passwd = exec(&vm, &["getent", "passwd", &user]).must("getent passwd");
    assert!(passwd.ends_with("/usr/sbin/nologin"), "{passwd}");
    let groups = groups_of(&vm, &user);
    for privileged in ["root", "sudo", "wheel", "adm", "docker", "disk", "shadow"] {
        assert!(!groups.contains(privileged), "{user} is in {privileged}");
    }

    // There is no sudo in the image, so there is nothing to escalate with.
    assert!(!sh(&vm, "command -v sudo").ok(), "sudo is installed");
    assert!(!as_agent(&vm, &a, "sudo -n true").ok());
}

#[tokio::test]
async fn ensure_desktop_is_idempotent_and_leaves_a_running_unit_alone() {
    let Some(vm) = vm(Role::Shared) else { return };
    let id = new_agent();
    let display = next_display();
    let first = ensure_on(&vm, &id, false, display).await;
    let (pid, invocation_id) = (main_pid(&vm, &id), invocation(&vm, &id));
    let uid = exec(&vm, &["id", "-u", &first.user]).must("id -u");

    for _ in 0..2 {
        let again = ensure_on(&vm, &id, false, display).await;
        assert_eq!(again, first);
    }
    assert_eq!(main_pid(&vm, &id), pid, "the desktop process was restarted");
    assert_eq!(
        invocation(&vm, &id),
        invocation_id,
        "the unit was restarted"
    );
    assert_eq!(show(&vm, &unit_of(&id), "NRestarts"), "0");
    assert_eq!(exec(&vm, &["id", "-u", &first.user]).must("id -u"), uid);
    let entries = sh(&vm, &format!("getent passwd | grep -c '^{}:'", first.user)).must("count");
    assert_eq!(entries, "1", "the user exists exactly once");
}

#[tokio::test]
async fn vnc_is_an_owner_only_unix_socket_owned_by_the_agent_and_never_tcp() {
    let Some(vm) = vm(Role::Shared) else { return };
    let id = new_agent();
    let info = ensure(&vm, &id, false).await;
    // x11vnc creates the socket under the session's umask 077: no group or other bits at all.
    let socket = exec(&vm, &["stat", "-c", "%a %U %F", &info.vnc_socket]).must("stat vnc.sock");
    let (mode, owner) = socket.split_once(' ').expect("stat output");
    assert!(
        mode.len() == 3 && mode.ends_with("00") && mode.starts_with(['6', '7']),
        "vnc.sock mode {mode} must be owner-only"
    );
    assert_eq!(owner, format!("{} socket", info.user));
    assert_eq!(
        exec(
            &vm,
            &["stat", "-c", "%a %U", &format!("/run/magnet/{}", info.user)]
        )
        .must("stat"),
        format!("700 {}", info.user)
    );
    // The session binds no TCP port of its own: the VM's listeners stay the daemon's two.
    let listening = sh(
        &vm,
        "cat /proc/net/tcp /proc/net/tcp6 | awk 'NR>1 && $4==\"0A\" {print $2}'",
    )
    .must("listening sockets");
    let ports: BTreeSet<u16> = listening
        .lines()
        .map(|l| u16::from_str_radix(l.rsplit(':').next().unwrap(), 16).unwrap())
        .collect();
    assert_eq!(ports, BTreeSet::from([4230, 4231]), "{listening}");
    let processes = sh(&vm, &format!("ps -u {} -o args=", info.user)).must("ps");
    assert!(processes.contains("Xvfb"), "{processes}");
    assert!(processes.contains("-nolisten tcp"), "{processes}");
    assert!(processes.contains("x11vnc"), "{processes}");
    assert!(processes.contains("-rfbport 0"), "{processes}");
}

#[tokio::test]
async fn agents_cannot_read_each_others_profile_environment_or_tmp() {
    let Some(vm) = vm(Role::Shared) else { return };
    let (a, b) = (new_agent(), new_agent());
    let info_a = ensure(&vm, &a, false).await;
    let info_b = ensure(&vm, &b, false).await;
    let (user_a, home_a) = (user_of(&a), format!("/home/{}", user_of(&a)));
    let profile = format!("{home_a}/.config/chromium-profile/Default");
    let cookies = format!("{profile}/Cookies");

    // Chromium creates Default/Cookies on first start; make sure there is a file to protect.
    as_agent(
        &vm,
        &a,
        &format!("mkdir -p '{profile}' && echo session-secret >> '{cookies}'"),
    )
    .must("seed cookies");

    // From another agent's own user (fresh process): every path of A is EACCES.
    let denied = |out: Out, what: &str| {
        assert!(!out.ok(), "{what} succeeded: {}", out.text());
        assert!(
            out.text().contains("Permission denied"),
            "{what} should be EACCES, got: {}",
            out.text()
        );
    };
    denied(
        as_agent(&vm, &b, &format!("ls '{home_a}'")),
        "list A's home",
    );
    denied(
        as_agent(&vm, &b, &format!("cat '{cookies}'")),
        "read A's Cookies",
    );
    denied(
        as_agent(&vm, &b, &format!("stat '{}'", info_a.vnc_socket)),
        "reach A's vnc.sock",
    );
    denied(
        as_agent(&vm, &b, &format!("ls '/run/magnet/{user_a}'")),
        "list A's run dir",
    );
    let pid_a = main_pid(&vm, &a);
    denied(
        as_agent(&vm, &b, &format!("cat /proc/{pid_a}/environ")),
        "read A's /proc/<pid>/environ",
    );
    denied(
        as_agent(&vm, &b, &format!("ls /proc/{pid_a}/fd")),
        "list A's /proc/<pid>/fd",
    );

    // Inside B's desktop unit the other homes are not even visible (ProtectHome=tmpfs).
    let homes = in_unit(&vm, &b, "ls /home").must("ls /home in B's unit");
    assert_eq!(homes, user_of(&b), "B's unit must see only its own home");
    assert!(!in_unit(&vm, &b, &format!("cat '{cookies}'")).ok());
    assert!(!in_unit(&vm, &b, &format!("test -e '{}'", info_a.vnc_socket)).ok());

    // PrivateTmp: a file A drops in /tmp, and A's X socket, are invisible to B and to the VM.
    in_unit(&vm, &a, "echo a-private > /tmp/a-private").must("write A's /tmp");
    assert!(in_unit(&vm, &a, "test -e /tmp/a-private").ok());
    assert!(
        !in_unit(&vm, &b, "test -e /tmp/a-private").ok(),
        "B sees A's /tmp"
    );
    assert!(
        !sh(&vm, "test -e /tmp/a-private").ok(),
        "the VM's /tmp has A's file"
    );
    let x_sockets_b = in_unit(&vm, &b, "ls -A /tmp/.X11-unix").stdout;
    assert_ne!(info_a.display, info_b.display);
    assert!(
        !x_sockets_b
            .lines()
            .any(|l| l == format!("X{}", info_a.display)),
        "B sees A's X socket: {x_sockets_b}"
    );
    assert!(
        in_unit(&vm, &a, "ls -A /tmp/.X11-unix")
            .stdout
            .lines()
            .any(|l| l == format!("X{}", info_a.display)),
        "A's own X socket is in its private /tmp"
    );
}

#[tokio::test]
async fn shared_is_root_shared_2770_with_a_default_acl_and_agents_edit_each_others_files() {
    let Some(vm) = vm(Role::Shared) else { return };
    let (a, b) = (new_agent(), new_agent());
    ensure(&vm, &a, false).await;
    ensure(&vm, &b, false).await;

    assert_eq!(
        exec(&vm, &["stat", "-c", "%U:%G %a", "/shared"]).must("stat /shared"),
        "root:shared 2770"
    );
    let acl = exec(&vm, &["getfacl", "-p", "/shared"]).must("getfacl");
    assert!(
        acl.contains("default:group::rwx"),
        "no default g::rwX ACL:\n{acl}"
    );
    for id in [&a, &b] {
        assert!(groups_of(&vm, &user_of(id)).contains("shared"));
        assert!(read_write_paths(&vm, id).contains("/shared"));
        let status = proc_status(&vm, main_pid(&vm, id));
        assert_eq!(status_field(&status, "Umask"), "0077", "the unit's UMask");
        assert!(
            status_field(&status, "Groups")
                .split_whitespace()
                .any(|g| g == shared_gid(&vm)),
            "the desktop process is not in group shared"
        );
    }

    // The unit's umask is 0077, yet files A creates are group-writable through the default ACL.
    let dir = format!("/shared/{}", user_of(&a));
    in_unit(
        &vm,
        &a,
        &format!("mkdir '{dir}' && echo from-a > '{dir}/a.txt' && mkdir '{dir}/sub' && echo 1 > '{dir}/sub/f.txt'"),
    )
    .must("A creates files in /shared");
    assert_eq!(
        exec(&vm, &["stat", "-c", "%a %U:%G", &format!("{dir}/a.txt")]).must("stat a.txt"),
        format!("660 {}:shared", user_of(&a))
    );
    assert_eq!(
        exec(&vm, &["stat", "-c", "%a", &format!("{dir}/sub")]).must("stat sub"),
        "2770"
    );

    // B reads, edits, renames and deletes A's files and directories.
    in_unit(
        &vm,
        &b,
        &format!(
            "set -e; test \"$(cat '{dir}/a.txt')\" = from-a; echo more >> '{dir}/a.txt'; \
             mv '{dir}/a.txt' '{dir}/renamed.txt'; echo edited > '{dir}/sub/f.txt'; \
             mv '{dir}/sub/f.txt' '{dir}/sub/g.txt'; rm '{dir}/sub/g.txt'; rmdir '{dir}/sub'; \
             echo b-file > '{dir}/b.txt'"
        ),
    )
    .must("B edits A's files in /shared");
    assert_eq!(
        exec(&vm, &["cat", &format!("{dir}/renamed.txt")]).must("cat renamed"),
        "from-a\nmore"
    );
    // And A can in turn edit and delete B's file.
    in_unit(
        &vm,
        &a,
        &format!("set -e; echo more >> '{dir}/b.txt'; rm '{dir}/b.txt' '{dir}/renamed.txt'; rmdir '{dir}'"),
    )
    .must("A edits B's file in /shared");
    assert!(!sh(&vm, &format!("test -e '{dir}'")).ok());
}

#[tokio::test]
async fn an_isolated_vm_without_shared_enabled_has_no_shared_folder_for_its_agent() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    ensure(&vm, &id, false).await;
    let user = user_of(&id);
    assert!(
        !sh(&vm, "test -e /shared").ok(),
        "/shared exists on an isolated VM"
    );
    assert!(!groups_of(&vm, &user).contains("shared"));
    assert!(!read_write_paths(&vm, &id).contains("/shared"));
    assert!(!in_unit(&vm, &id, "ls /shared").ok());
    assert!(!in_unit(&vm, &id, "mkdir /shared").ok());
    let status = proc_status(&vm, main_pid(&vm, &id));
    assert!(
        !status_field(&status, "Groups")
            .split_whitespace()
            .any(|g| g == shared_gid(&vm)),
        "the desktop process is in group shared"
    );
}

#[tokio::test]
async fn shared_enabled_toggles_access_on_an_isolated_vm_even_with_files_in_shared() {
    let Some(vm) = vm(Role::Flip) else { return };
    let id = new_agent();
    let (user, display) = (user_of(&id), next_display());

    // Enabled: /shared is provisioned and the agent's desktop can use it.
    ensure_on(&vm, &id, true, display).await;
    assert_eq!(
        exec(&vm, &["stat", "-c", "%U:%G %a", "/shared"]).must("stat /shared"),
        "root:shared 2770"
    );
    assert!(groups_of(&vm, &user).contains("shared"));
    assert!(read_write_paths(&vm, &id).contains("/shared"));
    in_unit(&vm, &id, "echo kept > /shared/keep.txt").must("write /shared while enabled");

    // Disabled while /shared holds data (bug 1): EnsureDesktop must still succeed, drop the
    // agent from the group, and keep the data.
    let (pid, invocation_id) = (main_pid(&vm, &id), invocation(&vm, &id));
    ensure_on(&vm, &id, false, display).await;
    assert!(
        !groups_of(&vm, &user).contains("shared"),
        "the agent must leave group shared when sharing is disabled"
    );
    assert_eq!(
        exec(&vm, &["cat", "/shared/keep.txt"]).must("cat keep.txt"),
        "kept",
        "user data in /shared is never deleted"
    );
    // A running desktop keeps its access until it restarts: the process was not touched and its
    // supplementary groups are fixed at start.
    assert_eq!(main_pid(&vm, &id), pid);
    assert_eq!(invocation(&vm, &id), invocation_id);
    in_unit(&vm, &id, "echo still >> /shared/keep.txt").must("running desktop keeps access");

    // After a restart the desktop has no access to /shared any more.
    stop(&vm, &id).await;
    ensure_on(&vm, &id, false, display).await;
    assert_ne!(invocation(&vm, &id), invocation_id, "the unit restarted");
    assert!(!read_write_paths(&vm, &id).contains("/shared"));
    assert!(!groups_of(&vm, &user).contains("shared"));
    assert!(
        !in_unit(&vm, &id, "cat /shared/keep.txt").ok(),
        "read after disabling"
    );
    assert!(
        !in_unit(&vm, &id, "echo x > /shared/new.txt").ok(),
        "write after disabling"
    );
    assert!(
        !as_agent(&vm, &id, "ls /shared").ok(),
        "fresh process lists /shared"
    );
    assert_eq!(
        exec(&vm, &["cat", "/shared/keep.txt"]).must("cat keep.txt"),
        "kept\nstill"
    );

    // Enabling again restores access, and the files are still there.
    stop(&vm, &id).await;
    ensure_on(&vm, &id, true, display).await;
    assert!(groups_of(&vm, &user).contains("shared"));
    assert_eq!(
        in_unit(&vm, &id, "cat /shared/keep.txt").must("read after re-enabling"),
        "kept\nstill"
    );
    in_unit(&vm, &id, "echo again > /shared/again.txt").must("write after re-enabling");
}

#[tokio::test]
async fn desktops_cannot_escalate_and_run_under_hardening_and_resource_limits() {
    let Some(vm) = vm(Role::Shared) else { return };
    let id = new_agent();
    ensure(&vm, &id, false).await;
    let unit = unit_of(&id);

    // No setuid or setgid file anywhere in the image's filesystem, and no sudo. (find errors for
    // files that vanish mid-walk, e.g. /etc/shadow.<pid> while useradd runs, are not findings.)
    let privileged = sh(
        &vm,
        "find / -xdev -type f \\( -perm -4000 -o -perm -2000 \\) -print 2>/dev/null || true",
    )
    .must("find setuid files");
    assert_eq!(privileged, "", "setuid/setgid files in the image");
    assert!(!sh(
        &vm,
        "ls /usr/bin/sudo /usr/sbin/sudo /etc/sudoers 2>/dev/null"
    )
    .ok());

    for (property, expected) in [
        ("User", user_of(&id).as_str()),
        ("NoNewPrivileges", "yes"),
        ("PrivateTmp", "yes"),
        ("PrivateDevices", "yes"),
        ("ProtectSystem", "strict"),
        ("ProtectHome", "tmpfs"),
        ("ProtectKernelTunables", "yes"),
        ("ProtectControlGroups", "yes"),
        ("RestrictSUIDSGID", "yes"),
        ("UMask", "0077"),
        (
            "Slice",
            format!("magnet_agent_{}.slice", id.to_ascii_lowercase()).as_str(),
        ),
        ("MemoryMax", "2147483648"),
        ("TasksMax", "512"),
        ("CPUQuotaPerSecUSec", "2s"),
    ] {
        assert_eq!(show(&vm, &unit, property), expected, "{property} of {unit}");
    }

    // The limits are enforced by the kernel, not just declared.
    let cgroup = show(&vm, &unit, "ControlGroup");
    let read = |file: &str| sh(&vm, &format!("cat '/sys/fs/cgroup{cgroup}/{file}'")).must(file);
    assert_eq!(read("memory.max"), "2147483648");
    assert_eq!(read("pids.max"), "512");
    assert_eq!(read("cpu.max"), "200000 100000");

    // The running desktop is unprivileged and cannot gain privileges.
    let status = proc_status(&vm, main_pid(&vm, &id));
    let uid: u32 = status_field(&status, "Uid")
        .split_whitespace()
        .next()
        .unwrap()
        .parse()
        .unwrap();
    assert!(uid >= MIN_AGENT_UID, "the desktop runs as uid {uid}");
    assert_eq!(status_field(&status, "NoNewPrivs"), "1");
    assert_eq!(status_field(&status, "CapEff"), "0000000000000000");
    for attempt in [
        "touch /usr/local/bin/pwned",
        "touch /etc/pwned",
        "mount -t tmpfs none /mnt",
        "chown root /home",
        "su -c true root",
    ] {
        let out = in_unit(&vm, &id, attempt);
        assert!(
            !out.ok(),
            "`{attempt}` succeeded in the agent's unit: {}",
            out.text()
        );
    }
}

#[tokio::test]
async fn stop_and_restart_keep_the_user_home_and_chromium_profile() {
    let Some(vm) = vm(Role::Shared) else { return };
    let id = new_agent();
    let (user, display) = (user_of(&id), next_display());
    let home = format!("/home/{user}");
    let profile = format!("{home}/.config/chromium-profile");
    let info = ensure_on(&vm, &id, false, display).await;
    let uid = exec(&vm, &["id", "-u", &user]).must("id -u");
    let first_invocation = invocation(&vm, &id);

    // Chromium writes its profile on first start; wait for it, then add our own markers.
    let local_state = format!("{profile}/Local State");
    wait_until("Chromium to write its profile", || {
        exec(&vm, &["test", "-s", &local_state]).ok()
    });
    in_unit(
        &vm,
        &id,
        &format!("mkdir -p '{profile}/Default' && echo cookie > '{profile}/Default/marker' && echo notes > '{home}/notes.txt'"),
    )
    .must("write marker files");

    stop(&vm, &id).await;
    stop(&vm, &id).await; // stopping a stopped desktop is fine
    assert!(
        !is_active(&vm, &id),
        "the unit is still active after StopDesktop"
    );
    assert!(
        !sh(&vm, &format!("test -e '{}'", info.vnc_socket)).ok(),
        "vnc.sock remains"
    );
    assert_eq!(
        exec(&vm, &["id", "-u", &user]).must("id -u"),
        uid,
        "the user is kept"
    );
    assert_eq!(
        exec(&vm, &["cat", &format!("{profile}/Default/marker")]).must("cat marker"),
        "cookie"
    );
    assert_eq!(
        exec(&vm, &["cat", &format!("{home}/notes.txt")]).must("cat notes"),
        "notes"
    );

    let again = ensure_on(&vm, &id, false, display).await;
    assert_eq!(again.user, user);
    assert!(is_active(&vm, &id));
    assert_ne!(invocation(&vm, &id), first_invocation, "a new unit run");
    assert_eq!(
        exec(&vm, &["id", "-u", &user]).must("id -u"),
        uid,
        "same uid after restart"
    );
    assert_eq!(
        in_unit(&vm, &id, &format!("cat '{profile}/Default/marker'")).must("marker in the unit"),
        "cookie"
    );
    assert_eq!(
        exec(&vm, &["stat", "-c", "%a %U", &profile]).must("stat profile"),
        format!("700 {user}")
    );
    assert_eq!(
        exec(&vm, &["stat", "-c", "%a %U", &home]).must("stat home"),
        format!("700 {user}")
    );
    // The profile Chromium wrote before the stop is the one it reopens.
    assert!(
        exec(&vm, &["test", "-s", &local_state]).ok(),
        "Chromium's Local State vanished"
    );
}

#[tokio::test]
async fn invalid_ids_displays_kinds_and_callers_are_refused_and_create_no_user() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let users_before = agent_users(&vm);

    // Non-ULID agent ids and out-of-range displays are InvalidArgument.
    let ok_id = new_agent();
    for bad in [
        "",
        "root",
        "../etc/passwd",
        "$(id)",
        "01ARZ3NDEKTSV4RRFFQ69G5FA;",
        "91ARZ3NDEKTSV4RRFFQ69G5FAW",
        "01ARZ3NDEKTSV4RRFFQ69G5FAWX",
        "01ARZ3NDEKTSV4RRFFQ69G5FA",
        "01arz3ndektsv4rrffq69g5faw",
        "01ARZ3NDEKTSV4RRFFQ69G5FAU",
    ] {
        let err = try_ensure(&vm, Who::Runtime, bad, PbKind::Isolated as i32, false, 5)
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::InvalidArgument, "agent id {bad:?}: {err}");
        let mut c = client(&vm, Who::Runtime).await.unwrap();
        let stop = c
            .stop_desktop(StopDesktopRequest {
                agent_id: bad.to_string(),
            })
            .await
            .unwrap_err();
        assert_eq!(stop.code(), Code::InvalidArgument, "StopDesktop {bad:?}");
    }
    for display in [0, -1, 10_000, i32::MAX, i32::MIN] {
        let err = try_ensure(
            &vm,
            Who::Runtime,
            &ok_id,
            PbKind::Isolated as i32,
            false,
            display,
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.code(),
            Code::InvalidArgument,
            "display {display}: {err}"
        );
    }
    for kind in [0, 3, 99, -1] {
        let err = try_ensure(&vm, Who::Runtime, &ok_id, kind, false, 5)
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::InvalidArgument, "kind {kind}: {err}");
    }

    // A valid request from another workload, or with a certificate from an untrusted CA, is
    // refused before anything is provisioned.
    let other = new_agent();
    let err = try_ensure(
        &vm,
        Who::OtherWorkload,
        &other,
        PbKind::Isolated as i32,
        false,
        5,
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied, "{err}");
    let rogue = new_agent();
    let err = try_ensure(
        &vm,
        Who::UntrustedCa,
        &rogue,
        PbKind::Isolated as i32,
        false,
        5,
    )
    .await
    .expect_err("a certificate from an untrusted CA must not be accepted");
    assert!(
        !matches!(err.code(), Code::InvalidArgument | Code::Ok),
        "the untrusted client got past TLS: {err}"
    );

    for id in [&ok_id, &other, &rogue] {
        let user = user_of(id);
        assert!(!exec(&vm, &["id", "-u", &user]).ok(), "{user} was created");
        assert!(!sh(
            &vm,
            &format!("test -e /home/{user} || test -e /run/magnet/{user}")
        )
        .ok());
        assert!(!is_active(&vm, id));
    }
    // No malformed user appeared, whatever the other tests are creating concurrently.
    let valid_user = |u: &str| {
        u.strip_prefix("agent-").is_some_and(|rest| {
            rest.len() == 26
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
        })
    };
    let users_after = agent_users(&vm);
    assert!(
        users_after.iter().all(|u| valid_user(u)),
        "malformed agent users: {users_after:?} (before: {users_before:?})"
    );
}

async fn set_control(vm: &Vm, id: &str, held_by_user: bool) {
    client(vm, Who::Runtime)
        .await
        .unwrap()
        .set_control(SetControlRequest {
            agent_id: id.to_string(),
            held_by_user,
        })
        .await
        .unwrap_or_else(|e| panic!("SetControl({id}) failed: {e}"));
}

async fn agent_input(
    vm: &Vm,
    id: &str,
    display: i32,
    kind: &str,
    args: &[&str],
) -> Result<(), Status> {
    client(vm, Who::Runtime)
        .await?
        .agent_input(AgentInputRequest {
            agent_id: id.to_string(),
            display,
            kind: kind.to_string(),
            args: args.iter().map(ToString::to_string).collect(),
        })
        .await
        .map(|_| ())
}

/// Where the X pointer of the agent's desktop is, read as the agent itself.
fn pointer(vm: &Vm, id: &str, display: i32) -> String {
    as_agent(
        vm,
        id,
        &format!("DISPLAY=:{display} xdotool getmouselocation"),
    )
    .must("xdotool getmouselocation")
}

#[tokio::test]
async fn agent_input_is_refused_and_logged_while_the_user_holds_the_lock() {
    let Some(vm) = vm(Role::Shared) else { return };
    let id = new_agent();
    let display = next_display();
    ensure_on(&vm, &id, false, display).await;
    // Xvfb listens before the unix socket check passes; wait until X answers.
    wait_until("the X server to answer", || {
        as_agent(
            &vm,
            &id,
            &format!("DISPLAY=:{display} xdotool getmouselocation"),
        )
        .ok()
    });

    // The agent drives while the lock is free.
    agent_input(&vm, &id, display, "move", &["120", "130"])
        .await
        .unwrap_or_else(|e| panic!("AgentInput move failed: {e}"));
    assert!(pointer(&vm, &id, display).starts_with("x:120 y:130"));

    // The user takes the lock: agent input is refused with control_held_by_user and does nothing.
    set_control(&vm, &id, true).await;
    for (kind, args) in [
        ("move", vec!["300", "310"]),
        ("click", vec!["1"]),
        ("type", vec!["hello"]),
        ("key", vec!["ctrl+l"]),
    ] {
        let err = agent_input(&vm, &id, display, kind, &args)
            .await
            .expect_err("agent input must be refused while the user holds the lock");
        assert_eq!(err.code(), Code::FailedPrecondition, "{kind}: {err}");
        assert_eq!(err.message(), "control_held_by_user", "{kind}");
    }
    assert!(
        pointer(&vm, &id, display).starts_with("x:120 y:130"),
        "the refused move still moved the pointer"
    );
    let log = sh(
        &vm,
        "journalctl -u vm-daemon --no-pager -o cat | grep control_held_by_user",
    )
    .must("journal line for the refusal");
    assert!(
        log.contains(&user_of(&id)),
        "the refusal log names the agent user: {log}"
    );

    // Handing the lock back lets the agent drive again.
    set_control(&vm, &id, false).await;
    agent_input(&vm, &id, display, "move", &["300", "310"])
        .await
        .unwrap_or_else(|e| panic!("AgentInput after release failed: {e}"));
    assert!(pointer(&vm, &id, display).starts_with("x:300 y:310"));
    stop(&vm, &id).await;
}
