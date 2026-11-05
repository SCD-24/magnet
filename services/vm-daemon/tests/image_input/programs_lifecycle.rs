//! Proofs on the built image of when a program ends: one that backgrounds or daemonises itself
//! keeps running, the namespace's first process reaps its orphans, and the status survives.

use serde_json::Value;

use super::*;

/// A real daemon: double fork, new session, standard fds on `/dev/null`, then serves `PORT`.
const DOUBLE_FORK_DAEMON: &str = r#"
import http.server, os, sys
if os.fork(): os._exit(0)
os.setsid()
if os.fork(): os._exit(0)
null = os.open("/dev/null", os.O_RDWR)
for fd in (0, 1, 2): os.dup2(null, fd)
http.server.HTTPServer(("127.0.0.1", PORT), http.server.SimpleHTTPRequestHandler).serve_forever()
"#;

/// A daemon that keeps asking for threads for 3 s, so it holds the program at `TasksMax`, then says
/// how many it was refused and stays.
const CAP_HOG: &str = r#"
import os, threading, time
if os.fork(): os._exit(0)
os.setsid()
if os.fork(): os._exit(0)
null = os.open("/dev/null", os.O_RDWR)
for fd in (0, 1, 2): os.dup2(null, fd)
refused, end = 0, time.time() + 3
while time.time() < end:
    try:
        threading.Thread(target=time.sleep, args=(5,), daemon=True).start()
    except RuntimeError:
        refused += 1
with open(os.environ["HOME"] + "/capped", "w") as f: f.write(str(refused))
time.sleep(616)
"#;

/// Orphans 100 children, each one a zombie unless PID 1 reaps it, then stays running.
const ORPHAN_MAKER: &str =
    "i=0; while [ $i -lt 100 ]; do (true &); i=$((i+1)); done; echo orphaned; sleep 614";

/// The wrapper's processes and a foreground `sleep`, comfortably: `unshare`, the init, 3 shells
/// and the logger's shell and `head`, with a margin. 100 unreaped orphans would be far above it.
const LOW_PIDS: u32 = 16;

fn answers(vm: &Vm, port: u16) -> bool {
    let probe =
        format!("python3 -c 'import socket; socket.create_connection((\"127.0.0.1\", {port}), 1)'");
    sh(vm, &probe).ok()
}

/// What the daemon says about the agent's programs, by name.
async fn state_of(vm: &Vm, id: &str, name: &str) -> Option<String> {
    let listed = input(vm, id, 0, "list_programs", &[]).await.unwrap();
    let listed: Value = serde_json::from_slice(&listed).unwrap();
    let programs = listed["programs"].as_array().unwrap();
    let found = programs.iter().find(|p| p["name"] == name)?;
    Some(found["state"].as_str().unwrap().to_string())
}

/// The file `name` of the unit's cgroup, read on the VM.
fn cgroup_read(vm: &Vm, unit: &str, name: &str) -> String {
    let cgroup = show(vm, unit, "ControlGroup");
    sh(vm, &format!("cat /sys/fs/cgroup{cgroup}/{name}")).must("read the cgroup")
}

/// How many of the agent's processes on the VM are zombies. Scans all of `/proc`, because a zombie
/// has already left its cgroup's `cgroup.procs`.
fn zombies_of(vm: &Vm, id: &str) -> usize {
    let uid = exec(vm, &["id", "-u", &user_of(id)]).must("id -u");
    let script = format!(
        "for s in /proc/[0-9]*/status; do \
         grep -qs '^State:.Z' $s && grep -qs '^Uid:.{uid}' $s && echo x; done | wc -l"
    );
    sh(vm, &script).must("count the zombies").parse().unwrap()
}

/// The server must keep answering after the start returned, be listed as running, and be gone
/// after `stop_program`.
async fn assert_stays_up_until_stopped(vm: &Vm, id: &str, name: &str, command: &str, port: u16) {
    let unit = start_program(vm, id, name, command);
    wait_until("the server to answer", || answers(vm, port));
    let cgroup_before = cgroup_read(vm, &unit, "pids.current");
    assert!(answers(vm, port), "{name}: died after its first answer");
    assert_eq!(sub_state(vm, &unit), "running", "{name}");
    assert_eq!(state_of(vm, id, name).await.as_deref(), Some("running"));
    eprintln!("BACKGROUND PROOF {name}: answers, running, pids {cgroup_before}");

    input(vm, id, 0, "stop_program", &[name]).await.unwrap();
    assert!(!answers(vm, port), "{name}: stop_program left the server");
    assert_eq!(state_of(vm, id, name).await, None, "{name}: still listed");
}

#[tokio::test]
async fn a_server_that_backgrounds_or_daemonises_itself_keeps_running_until_it_is_stopped() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    x_desktop(&vm, &id).await;
    let serve = |port: u16| format!("python3 -m http.server {port}");
    let daemon = DOUBLE_FORK_DAEMON.replace("PORT", "41203");
    let shapes = [
        ("bg", format!("{} >/tmp/h.log 2>&1 &", serve(41201)), 41201),
        ("nohup", format!("nohup {} >x 2>&1 &", serve(41202)), 41202),
        ("daemon", python(&daemon), 41203),
    ];
    for (name, command, port) in &shapes {
        assert_stays_up_until_stopped(&vm, &id, name, command, *port).await;
    }
    stop(&vm, &id).await;
}

#[tokio::test]
async fn orphans_are_reaped_for_the_whole_life_of_the_program() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    x_desktop(&vm, &id).await;
    let unit = start_program(&vm, &id, "orphans", ORPHAN_MAKER);
    let log = format!("/home/{}/.magnet-programs/orphans.log", user_of(&id));
    wait_until("the orphans", || {
        sh(&vm, &format!("grep -q orphaned {log}")).ok()
    });
    wait_until("the zombies to be reaped", || zombies_of(&vm, &id) == 0);
    let pids: u32 = cgroup_read(&vm, &unit, "pids.current").parse().unwrap();
    eprintln!("ZOMBIE PROOF: 100 orphans, 0 zombies, pids.current {pids}");
    assert!(pids <= LOW_PIDS, "pids.current {pids}");
    assert_eq!(sub_state(&vm, &unit), "running");
    input(&vm, &id, 0, "stop_program", &["orphans"])
        .await
        .unwrap();
    stop(&vm, &id).await;
}

#[tokio::test]
async fn a_foreground_program_is_exited_on_status_0_and_failed_on_any_other() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    x_desktop(&vm, &id).await;
    let ok = start_program(&vm, &id, "good", "echo fine; exit 0");
    let bad = start_program(&vm, &id, "bad", "exit 9");
    wait_until("both to end", || {
        sub_state(&vm, &ok) != "running" && sub_state(&vm, &bad) != "running"
    });
    assert_eq!(state_of(&vm, &id, "good").await.as_deref(), Some("exited"));
    assert_eq!(state_of(&vm, &id, "bad").await.as_deref(), Some("failed"));
    assert_eq!(show(&vm, &bad, "ExecMainStatus"), "9");
    for name in ["good", "bad"] {
        input(&vm, &id, 0, "stop_program", &[name]).await.unwrap();
    }
    stop(&vm, &id).await;
}

#[tokio::test]
async fn a_program_whose_shell_exited_runs_until_its_last_process_and_keeps_the_shells_status() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    x_desktop(&vm, &id).await;
    let unit = start_program(&vm, &id, "orphan", "sleep 615 >/dev/null 2>&1 & exit 5");
    wait_until("only the init and the child to be left", || {
        let procs = cgroup_read(&vm, &unit, "cgroup.procs");
        procs.lines().count() == 3
    });
    assert_eq!(sub_state(&vm, &unit), "running");
    assert_eq!(
        state_of(&vm, &id, "orphan").await.as_deref(),
        Some("running")
    );

    let kill = r"for p in /proc/[0-9]*; do tr '\0' ' ' <$p/cmdline 2>/dev/null | grep -qx 'sleep 615 ' && kill -9 ${p#/proc/}; done; true";
    sh(&vm, kill).must("kill the child");
    wait_until("the program to end", || sub_state(&vm, &unit) != "running");
    assert_eq!(
        state_of(&vm, &id, "orphan").await.as_deref(),
        Some("failed")
    );
    assert_eq!(show(&vm, &unit, "ExecMainStatus"), "5");
    input(&vm, &id, 0, "stop_program", &["orphan"])
        .await
        .unwrap();
    stop(&vm, &id).await;
}

#[tokio::test]
async fn a_daemon_held_at_the_tasks_cap_is_not_killed_by_its_first_process() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    x_desktop(&vm, &id).await;
    let unit = start_program(&vm, &id, "hog", &python(CAP_HOG));
    let capped = format!("/home/{}/capped", user_of(&id));
    wait_until("the hog to finish", || {
        sh(&vm, &format!("test -s {capped}")).ok()
    });
    let refused: u32 = sh(&vm, &format!("cat {capped}"))
        .must("read")
        .parse()
        .unwrap();
    eprintln!("CAP PROOF: {refused} threads refused, still running");
    assert!(refused > 0, "the daemon never reached the cap");
    assert_eq!(sub_state(&vm, &unit), "running");
    input(&vm, &id, 0, "stop_program", &["hog"]).await.unwrap();
    stop(&vm, &id).await;
}
