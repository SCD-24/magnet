//! Environment, skipping and in-VM helpers shared by the real-container test targets.

#![allow(dead_code, clippy::result_large_err)]

use std::collections::BTreeSet;
use std::process::Command;
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use guard_proto::computer::v1::VmKind as PbKind;
use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::{EnsureDesktopRequest, EnsureDesktopResponse, StopDesktopRequest};
use service_kit::mtls::MtlsConfig;
use tonic::transport::Channel;
use tonic::Status;

pub const ALPHABET: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// Lowest uid the daemon gives an agent.
pub const MIN_AGENT_UID: u32 = 20_000;

// --- environment and skipping ------------------------------------------------------------------

#[derive(Clone, Copy)]
pub enum Role {
    Shared,
    Isolated,
    Flip,
    Large,
}

impl Role {
    pub fn key(self) -> &'static str {
        match self {
            Self::Shared => "SHARED",
            Self::Isolated => "ISOLATED",
            Self::Flip => "FLIP",
            Self::Large => "LARGE",
        }
    }

    pub fn kind(self) -> PbKind {
        match self {
            Self::Shared => PbKind::Shared,
            Self::Isolated | Self::Flip | Self::Large => PbKind::Isolated,
        }
    }
}

#[derive(Clone, Copy)]
pub enum Who {
    /// `spiffe://magnet.local/computer-runtime`, the only permitted caller.
    Runtime,
    /// A valid certificate of another workload (`/platform-api`).
    OtherWorkload,
    /// `/computer-runtime`, but issued by a CA the daemon does not trust.
    UntrustedCa,
}

pub struct Vm {
    pub container: String,
    pub grpc: String,
    pub role: Role,
}

pub fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

pub fn var(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|v| !v.is_empty())
}

/// The VM of `role`, or `None` (with a note) when the suite is not enabled.
pub fn vm(role: Role) -> Option<Vm> {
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

pub struct Out {
    pub status: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Out {
    pub fn ok(&self) -> bool {
        self.status == 0
    }

    pub fn text(&self) -> String {
        format!("{}{}", self.stdout, self.stderr)
    }

    /// Stdout of a command that must have succeeded.
    pub fn must(self, what: &str) -> String {
        assert!(
            self.ok(),
            "{what} failed ({}): {}",
            self.status,
            self.text()
        );
        self.stdout.trim().to_string()
    }
}

pub fn engine() -> Vec<String> {
    var("AGENT_VM_ENGINE")
        .unwrap_or_else(|| "docker".into())
        .split_whitespace()
        .map(str::to_string)
        .collect()
}

pub fn exec(vm: &Vm, args: &[&str]) -> Out {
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
pub fn sh(vm: &Vm, script: &str) -> Out {
    exec(vm, &["sh", "-c", script])
}

/// `sh -c script` as the agent's Linux user in a fresh process (not inside its unit).
pub fn as_agent(vm: &Vm, id: &str, script: &str) -> Out {
    exec(
        vm,
        &["runuser", "-u", &user_of(id), "--", "sh", "-c", script],
    )
}

/// `sh -c script` as the agent with the X client environment of its desktop: `DISPLAY` and the
/// `XAUTHORITY` cookie file `desktop-session` writes in the agent's run directory.
pub fn as_agent_x(vm: &Vm, id: &str, display: i32, script: &str) -> Out {
    let user = user_of(id);
    as_agent(
        vm,
        id,
        &format!("DISPLAY=:{display} XAUTHORITY=/run/magnet/{user}/Xauthority {script}"),
    )
}

pub fn show(vm: &Vm, unit: &str, property: &str) -> String {
    exec(vm, &["systemctl", "show", "-p", property, "--value", unit]).must("systemctl show")
}

pub fn main_pid(vm: &Vm, id: &str) -> u32 {
    let pid: u32 = show(vm, &unit_of(id), "MainPID").parse().expect("MainPID");
    assert!(pid > 0, "the desktop unit of {id} is not running");
    pid
}

pub fn proc_status(vm: &Vm, pid: u32) -> String {
    sh(vm, &format!("cat /proc/{pid}/status")).must("read /proc status")
}

pub fn status_field<'a>(status: &'a str, name: &str) -> &'a str {
    status
        .lines()
        .find_map(|l| l.strip_prefix(name).and_then(|r| r.strip_prefix(':')))
        .unwrap_or_else(|| panic!("no {name} in /proc status"))
        .trim()
}

/// Runs `script` the way the agent's desktop processes see the VM: in the mount namespace of the
/// unit's main process, with that process's uid, gid, supplementary groups, `NoNewPrivs` and the
/// unit's `UMask=0077`.
pub fn in_unit(vm: &Vm, id: &str, script: &str) -> Out {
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

pub fn unit_of(id: &str) -> String {
    format!("magnet-desktop-{}.service", id.to_ascii_lowercase())
}

pub fn user_of(id: &str) -> String {
    format!("agent-{}", id.to_ascii_lowercase())
}

pub fn invocation(vm: &Vm, id: &str) -> String {
    show(vm, &unit_of(id), "InvocationID")
}

pub fn is_active(vm: &Vm, id: &str) -> bool {
    exec(vm, &["systemctl", "is-active", "--quiet", &unit_of(id)]).ok()
}

pub fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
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
pub fn new_agent() -> String {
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

/// Displays one test target may use. The targets run against the same VMs, so each takes its own
/// range, starting at the `DISPLAY_BASE` its crate root sets (a multiple of this).
pub const DISPLAYS_PER_TARGET: i32 = 100;

/// The next display of this target's range.
pub fn next_display() -> i32 {
    static NEXT: AtomicI32 = AtomicI32::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    assert!(
        n < DISPLAYS_PER_TARGET,
        "the target used up its display range"
    );
    crate::DISPLAY_BASE + n
}

pub async fn channel(vm: &Vm, who: Who) -> Result<Channel, Status> {
    let prefix = match who {
        Who::Runtime => "AGENT_VM_TEST",
        Who::OtherWorkload => "AGENT_VM_WRONG",
        Who::UntrustedCa => "AGENT_VM_ROGUE",
    };
    let tls = MtlsConfig::from_env(prefix).unwrap_or_else(|e| panic!("{e}"));
    let domain = var("AGENT_VM_TLS_DOMAIN").unwrap_or_else(|| "localhost".into());
    Channel::from_shared(format!("https://{}", vm.grpc))
        .unwrap()
        .tls_config(tls.client_tls(&domain))
        .unwrap()
        .timeout(Duration::from_secs(60))
        .connect()
        .await
        .map_err(|e| Status::unavailable(format!("connect: {e}")))
}

pub async fn client(vm: &Vm, who: Who) -> Result<DesktopClient<Channel>, Status> {
    Ok(DesktopClient::new(channel(vm, who).await?))
}

pub async fn try_ensure(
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
pub async fn ensure(vm: &Vm, id: &str, shared_enabled: bool) -> EnsureDesktopResponse {
    ensure_on(vm, id, shared_enabled, next_display()).await
}

pub async fn ensure_on(
    vm: &Vm,
    id: &str,
    shared_enabled: bool,
    display: i32,
) -> EnsureDesktopResponse {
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

pub async fn stop(vm: &Vm, id: &str) {
    client(vm, Who::Runtime)
        .await
        .unwrap()
        .stop_desktop(StopDesktopRequest {
            agent_id: id.to_string(),
        })
        .await
        .unwrap_or_else(|e| panic!("StopDesktop({id}) failed: {e}"));
}

pub fn groups_of(vm: &Vm, user: &str) -> BTreeSet<String> {
    exec(vm, &["id", "-nG", user])
        .must("id -nG")
        .split_whitespace()
        .map(str::to_string)
        .collect()
}

pub fn read_write_paths(vm: &Vm, id: &str) -> String {
    show(vm, &unit_of(id), "ReadWritePaths")
}

pub fn shared_gid(vm: &Vm) -> String {
    sh(vm, "getent group shared | cut -d: -f3").must("getent group shared")
}

pub fn agent_users(vm: &Vm) -> Vec<String> {
    sh(vm, "getent passwd | cut -d: -f1 | grep '^agent-' || true")
        .must("getent passwd")
        .lines()
        .map(str::to_string)
        .collect()
}
