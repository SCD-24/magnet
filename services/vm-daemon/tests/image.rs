//! Real-container tests of the agent VM image (#191).
//!
//! These drive a booted `deploy/docker/agent-vm.Dockerfile` image the way the Computer Runtime
//! does: over the daemon's mTLS `vmdaemon.v1.Desktop` gRPC API (port 4231), then inspect the VM
//! with `<engine> exec`. `scripts/agent-vm-test.sh` builds the image, boots four privileged
//! systemd containers (SHARED, ISOLATED, FLIP and LARGE, see below), mints throwaway certificates
//! and runs this file with the environment documented there.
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
//! - LARGE: an isolated VM bigger than the default size, for the guest-size limits.
//!
//! ISOLATED and FLIP are confined to the default VM size (2 GiB, 2 CPUs), so the daemon computes the
//! default limits on any host. SHARED has 4 GiB and 2 CPUs; the desktop keeps the default 2G and
//! 200% there, because half of its memory does not exceed the 2 GiB floor, but the programs memory
//! cap is 2048M, not 768M.

#![allow(clippy::too_many_lines, clippy::result_large_err)]
mod image_common;

use std::collections::BTreeSet;

use image_common::*;

/// First display of this target's range (see [`image_common::next_display`]).
const DISPLAY_BASE: i32 = 100;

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

/// The uid and gid the image gives the verify user (`deploy/docker/agent-vm.Dockerfile`).
const VERIFY_UID: u32 = 19_990;

#[test]
fn the_verify_user_has_a_fixed_uid_below_the_agent_range_and_no_home_or_login() {
    let Some(vm) = vm(Role::Shared) else { return };
    for flag in ["-u", "-g"] {
        let id = exec(&vm, &["id", flag, "magnet-verify"]).must("id of magnet-verify");
        let id: u32 = id.parse().expect("a numeric id");
        assert_eq!(id, VERIFY_UID, "id {flag} magnet-verify");
        assert!(id < MIN_AGENT_UID, "{id} is in the agent range");
    }
    let passwd = exec(&vm, &["getent", "passwd", "magnet-verify"]).must("getent passwd");
    assert!(
        passwd.ends_with(":/nonexistent:/usr/sbin/nologin"),
        "{passwd}"
    );
    assert!(
        !exec(&vm, &["test", "-e", "/nonexistent"]).ok(),
        "the verify user's home exists"
    );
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

    let slice = format!("magnet_agent_{}.slice", id.to_ascii_lowercase());
    assert_eq!(show(&vm, &slice, "TasksMax"), "1024", "twice the unit cap");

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

/// Commands agents may rely on, shared with `@magnet/api-contract` (`VM_BASE_COMMANDS`; the TS
/// test keeps the two in sync).
const VM_BASE_COMMANDS_JSON: &str =
    include_str!("../../../packages/api-contract/fixtures/vm-base-commands.json");

#[tokio::test]
async fn the_image_provides_every_base_command_and_the_desktop_display_is_set() {
    let Some(vm) = vm(Role::Shared) else { return };
    let id = new_agent();
    let display = next_display();
    ensure_on(&vm, &id, false, display).await;

    let commands: Vec<serde_json::Value> =
        serde_json::from_str(VM_BASE_COMMANDS_JSON).expect("parse vm-base-commands.json");
    assert!(!commands.is_empty(), "the command fixture is empty");
    for entry in &commands {
        let command = entry["command"].as_str().expect("command is a string");
        let found = in_unit(&vm, &id, &format!("command -v '{command}'"));
        assert!(found.ok(), "`{command}` is missing in the agent's unit");
    }

    // The unit's main process (the session script) is not given DISPLAY at exec; the script exports
    // it for what it starts. So read the environment of x11vnc, which the script starts after the
    // export and which needs the display: the desktop's processes have it, so the agent never
    // starts an X server. (Chromium rewrites its /proc/<pid>/environ with its command line.) x11vnc
    // may still be starting, and a process shows an empty environment while it execs.
    let cgroup = show(&vm, &unit_of(&id), "ControlGroup");
    let find_x11vnc = format!(
        "for p in $(cat '/sys/fs/cgroup{cgroup}/cgroup.procs'); do \
           [ \"$(cat /proc/$p/comm 2>/dev/null)\" = x11vnc ] || continue; \
           env=$(tr '\\0' '\\n' < /proc/$p/environ 2>/dev/null); \
           [ -n \"$env\" ] && {{ echo \"$env\"; exit 0; }}; \
         done; exit 1"
    );
    let mut environ = String::new();
    wait_until("x11vnc in the desktop unit", || {
        let out = sh(&vm, &find_x11vnc);
        environ = out.text();
        out.ok()
    });
    assert!(
        environ.lines().any(|l| l == format!("DISPLAY=:{display}")),
        "DISPLAY=:{display} is not set in x11vnc of the desktop unit: {environ}"
    );
}
