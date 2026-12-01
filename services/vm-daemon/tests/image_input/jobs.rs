//! Proofs on the built image of `run_job` units. The VMs run the tcp transport, where the daemon
//! refuses `run_job`. So the units here are the `systemd-run` lines the daemon generates for the
//! vsock transport, run as root in the VM, and the daemon's own `list_programs` and
//! `stop_program` act on them.

use serde_json::{json, Value};
use vm_daemon::desktop::{program_unit_name, RunJob};
use vm_daemon::host::Cmd;
use vm_daemon::transport::Transport;

use super::exec_options::{home_of, input, manager, run_cmd, x_desktop};
use super::*;

/// The random part of the unit names: 16 hex digits, as the daemon makes them.
const UNIT_RANDOM: &str = "00112233aabbccdd";
/// The runtime limit, in seconds, that stands in for a job's shortest one (a minute), so the
/// test does not wait a minute for the limit.
const SHORT_RUNTIME_S: u32 = 2;

/// A job without the registries: `command` for one minute, in `~/<cwd_rel>` or the home.
fn job(name: &str, command: &str, cwd_rel: Option<&str>) -> RunJob {
    RunJob {
        name: name.into(),
        command: command.into(),
        minutes: 1,
        cwd_rel: cwd_rel.map(String::from),
        registries: false,
        unattended: false,
    }
}

/// The unit (with `.service`) and the `systemd-run` line the daemon generates for `job` on vsock.
fn job_unit(id: &str, job: &RunJob) -> (String, Cmd) {
    let lower = id.to_ascii_lowercase();
    let unit = program_unit_name(&lower, UNIT_RANDOM, &job.name);
    let cmd = manager(Transport::Vsock).job_unit(&lower, &unit, job, false, &[]);
    (format!("{unit}.service"), cmd)
}

/// Starts `cmd` as root in the VM, after the slice cap the daemon sets first.
fn start(vm: &Vm, id: &str, cmd: &Cmd) {
    let limits = manager(Transport::Vsock).agent_slice_limits(&id.to_ascii_lowercase());
    run_cmd(vm, &limits).must("set-property on the agent slice");
    run_cmd(vm, cmd).must("systemd-run");
}

/// `cmd` with its `RuntimeMaxSec` replaced by `seconds`.
fn with_runtime(mut cmd: Cmd, seconds: u32) -> Cmd {
    let limits = cmd
        .args
        .iter_mut()
        .filter(|a| a.starts_with("RuntimeMaxSec="));
    let mut replaced = 0;
    for limit in limits {
        *limit = format!("RuntimeMaxSec={seconds}");
        replaced += 1;
    }
    assert_eq!(replaced, 1, "a job unit has one RuntimeMaxSec");
    cmd
}

/// What the daemon's `list_programs` answers for the agent.
async fn listed(vm: &Vm, id: &str) -> Value {
    let listed = input(vm, id, 0, "list_programs", &[]).await.unwrap();
    serde_json::from_slice(&listed).unwrap()
}

/// The agent's loaded program units, as `systemctl list-units` lists them.
fn program_units(vm: &Vm, id: &str) -> String {
    let pattern = format!("magnet-prog-{}-*.service", id.to_ascii_lowercase());
    let list = ["list-units", "--all", "--plain", "--no-legend", &pattern];
    let mut line = vec!["systemctl"];
    line.extend(list);
    exec(vm, &line).must("systemctl list-units")
}

/// A job without the network is a program unit described `job <name>`: it runs in its folder,
/// writes its log under `~/.magnet-programs`, and stays loaded as `active/exited` once it ended.
#[tokio::test]
async fn a_job_is_listed_as_a_job_writes_its_log_and_stays_loaded_after_an_early_exit() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    x_desktop(&vm, &id).await;
    let home = home_of(&id);
    as_agent(&vm, &id, &format!("mkdir -p {home}/work")).must("make the folder");
    let (unit, cmd) = job_unit(&id, &job("early", "pwd; echo job-done", Some("work")));
    start(&vm, &id, &cmd);
    wait_until("the job to end", || {
        show(&vm, &unit, "SubState") == "exited"
    });

    for (property, expected) in [
        ("ActiveState", "active"),
        ("Description", "job early"),
        ("RuntimeMaxUSec", "1min"),
        ("RemainAfterExit", "yes"),
        ("ExitType", "cgroup"),
        ("PrivateNetwork", "yes"),
    ] {
        assert_eq!(show(&vm, &unit, property), expected, "{property} of {unit}");
    }
    let units = program_units(&vm, &id);
    let line = units.lines().find(|l| l.starts_with(&unit));
    let line = line.unwrap_or_else(|| panic!("{unit} is not listed:\n{units}"));
    assert!(line.ends_with(" job early"), "{line}");
    let log = sh(&vm, &format!("cat {home}/.magnet-programs/early.log")).must("read the log");
    let lines: Vec<&str> = log.lines().collect();
    assert_eq!(
        lines,
        [format!("{home}/work").as_str(), "job-done"],
        "{log}"
    );
    let expected = json!({"programs": [{"name": "early", "state": "exited", "job": true}]});
    assert_eq!(listed(&vm, &id).await, expected);

    input(&vm, &id, 0, "stop_program", &["early"])
        .await
        .unwrap();
    stop(&vm, &id).await;
}

/// A job that is still running at its `RuntimeMaxSec` ends `failed` with the result `timeout`.
#[tokio::test]
async fn a_job_that_outlives_its_runtime_limit_ends_failed_with_the_result_timeout() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    x_desktop(&vm, &id).await;
    let (unit, cmd) = job_unit(&id, &job("slow", "sleep 617", None));
    start(&vm, &id, &with_runtime(cmd, SHORT_RUNTIME_S));
    wait_until("the limit to end the job", || {
        show(&vm, &unit, "ActiveState") == "failed"
    });
    assert_eq!(show(&vm, &unit, "Result"), "timeout");
    let expected = json!({"programs": [{"name": "slow", "state": "failed", "job": true}]});
    assert_eq!(listed(&vm, &id).await, expected);

    input(&vm, &id, 0, "stop_program", &["slow"]).await.unwrap();
    stop(&vm, &id).await;
}

/// On the tcp transport the daemon refuses a signed `run_job`: no unit is started and the
/// command does not run.
#[tokio::test]
async fn a_run_job_is_refused_on_tcp_and_nothing_runs() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    let display = x_desktop(&vm, &id).await;
    let ran = format!("{}/ran-job", home_of(&id));
    let command = format!("touch {ran}");
    let args = ["tcpjob", command.as_str(), "1", "", ""];
    let refused = input(&vm, &id, display, "run_job", &args).await;
    let refused = refused.expect_err("the tcp transport refuses run_job");
    assert_eq!(refused.code(), Code::Internal, "{refused}");
    assert_eq!(program_units(&vm, &id), "", "a unit was started");
    assert!(!exec(&vm, &["test", "-e", &ran]).ok(), "the command ran");
    stop(&vm, &id).await;
}
