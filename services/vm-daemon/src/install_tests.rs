//! Unit tests of the `install` agent input.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::Notify;

use crate::desktop::{
    DesktopConfig, DesktopManager, DesktopRequest, InputOutput, CONTENT_TYPE_JSON,
};
use crate::desktop_ready::fake::FakeProbe;
use crate::error::DesktopError;
use crate::host::{Cmd, FakeHost, Host, HostError, Limited, LimitedReply, Limits, Output};
use crate::install::{install_unit, parse, Installer, DENIED_PACKAGES, INSTALL_TIMEOUT_S};
use crate::shared::VmKind;

const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const BEFORE: &str = "bash=5.2-1\nlibjq1=1.6-1\n";
const AFTER: &str = "bash=5.2-1\njq=1.6-2\nlibjq1=1.6-2\n";
pub(crate) const STRIP: &str =
    "find / -xdev -type f ( -perm -4000 -o -perm -2000 ) -exec chmod a-s {} +";
pub(crate) const CLEAR_LISTS: &str = "find /var/lib/apt/lists -mindepth 1 -delete";
pub(crate) const DPKG: &str = "dpkg-query -W --showformat=${Package}=${Version}\\n";

/// A [`FakeHost`] whose package listing changes once the apt unit ran; with a gate, the apt
/// unit (or, with `strip_gate`, the setuid strip) says when it started and waits to be
/// released. With `panics`, the apt unit panics.
#[derive(Default)]
pub(crate) struct AptHost {
    pub(crate) inner: FakeHost,
    applied: AtomicBool,
    pub(crate) gate: Option<(Notify, Notify)>,
    pub(crate) strip_gate: Option<(Notify, Notify)>,
    panics: bool,
}

impl AptHost {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn gated() -> Arc<Self> {
        Arc::new(Self {
            gate: Some((Notify::new(), Notify::new())),
            ..Self::default()
        })
    }

    pub(crate) fn panicking() -> Arc<Self> {
        Arc::new(Self {
            panics: true,
            ..Self::default()
        })
    }

    pub(crate) fn gated_through_strip() -> Arc<Self> {
        Arc::new(Self {
            gate: Some((Notify::new(), Notify::new())),
            strip_gate: Some((Notify::new(), Notify::new())),
            ..Self::default()
        })
    }
}

/// Says that `gate` was reached and waits to be released; nothing without a gate.
async fn pass(gate: Option<&(Notify, Notify)>) {
    if let Some((started, release)) = gate {
        started.notify_one();
        release.notified().await;
    }
}

#[async_trait]
impl Host for AptHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        if cmd.line() == STRIP {
            pass(self.strip_gate.as_ref()).await;
        }
        let out = self.inner.run(cmd).await?;
        if cmd.program != "dpkg-query" {
            return Ok(out);
        }
        let listing = if self.applied.load(Ordering::SeqCst) {
            AFTER
        } else {
            BEFORE
        };
        Ok(Output {
            stdout: listing.into(),
            ..out
        })
    }

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        pass(self.gate.as_ref()).await;
        assert!(!self.panics, "apt unit panicked");
        self.applied.store(true, Ordering::SeqCst);
        self.inner.run_limited(cmd, limits).await
    }

    fn exists(&self, path: &str) -> bool {
        self.inner.exists(path)
    }
}

pub(crate) fn names(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| (*s).to_string()).collect()
}

fn json(out: &[u8]) -> serde_json::Value {
    serde_json::from_slice(out).unwrap()
}

#[test]
fn parse_keeps_valid_names_in_order() {
    let ok = names(&["jq", "libc6-dev", "g++", "python3.11", "a0"]);
    assert_eq!(parse(&ok).unwrap(), ok);
    let ten: Vec<String> = (0..10).map(|i| format!("pkg{i}")).collect();
    assert_eq!(parse(&ten).unwrap(), ten);
}

#[test]
fn parse_refuses_bad_counts_names_and_duplicates() {
    let eleven: Vec<String> = (0..11).map(|i| format!("pkg{i}")).collect();
    let long = "a".repeat(64);
    let bad: Vec<Vec<String>> = vec![
        vec![],
        eleven,
        names(&["j"]),
        names(&[&long]),
        names(&["Jq"]),
        names(&["-jq"]),
        names(&["+jq"]),
        names(&["j q"]),
        names(&["jq;rm"]),
        names(&["jq/x"]),
        names(&["jq_x"]),
        names(&["jq", "jq"]),
    ];
    for args in bad {
        assert!(
            matches!(parse(&args), Err(DesktopError::InvalidArgument(_))),
            "{args:?}"
        );
    }
    assert!(parse(&names(&[&"a".repeat(63)])).is_ok());
}

#[test]
fn parse_refuses_every_privilege_package() {
    for denied in [
        "sudo",
        "sudo-ldap",
        "doas",
        "opendoas",
        "policykit-1",
        "polkitd",
        "pkexec",
    ] {
        assert!(DENIED_PACKAGES.contains(&denied));
        let err = parse(&names(&["jq", denied])).unwrap_err();
        let DesktopError::InvalidArgument(m) = err else {
            panic!("{err:?}");
        };
        assert!(m.contains(denied) && m.contains("privileges"), "{m}");
    }
}

/// The `sh` script the install unit must run.
fn expected_script() -> String {
    let proxy = "-o Acquire::http::Proxy=http://127.0.0.1:3128 -o Acquire::https::Proxy=http://127.0.0.1:3128";
    format!(
        "log=/tmp/install.log\n\
         {{ apt-get {proxy} update && apt-get {proxy} install -y --no-install-recommends -- \"$@\"; }} >\"$log\" 2>&1\n\
         rc=$?\n\
         tail -c 65536 \"$log\"\n\
         exit $rc"
    )
}

#[test]
fn the_unit_runs_apt_as_root_behind_the_egress_relay_only() {
    let cmd = install_unit("magnet-install-1", &names(&["jq", "g++"]), &[]);
    assert_eq!(cmd.program, "systemd-run");
    let script = expected_script();
    let env = "Environment=HTTP_PROXY=http://127.0.0.1:3128 HTTPS_PROXY=http://127.0.0.1:3128 http_proxy=http://127.0.0.1:3128 https_proxy=http://127.0.0.1:3128 NO_PROXY=";
    let mut expected = names(&["--unit=magnet-install-1", "--collect", "--quiet"]);
    expected.extend(names(&["--wait", "--pipe"]));
    for p in [
        "PrivateTmp=yes",
        "IPAddressDeny=any",
        "IPAddressAllow=127.0.0.0/8 ::1/128 198.18.0.0/15",
        "SocketBindDeny=any",
        "RuntimeMaxSec=605",
        "TimeoutStopSec=10",
        "Environment=DEBIAN_FRONTEND=noninteractive",
        env,
    ] {
        expected.extend(names(&["--property", p]));
    }
    expected.extend(names(&["--", "/bin/sh", "-c", &script, "sh", "jq", "g++"]));
    assert_eq!(cmd.args, expected);
    assert!(!cmd
        .args
        .iter()
        .any(|a| a.starts_with("--uid") || a.starts_with("--gid")));
}

/// Installs `jq` on a host where apt prints `Setting up jq` and exits 0.
async fn install_jq() -> (Arc<AptHost>, InputOutput) {
    let host = AptHost::new();
    let reply = LimitedReply {
        status: 0,
        stdout: b"Setting up jq (1.6-2) ...\n".to_vec(),
        ..LimitedReply::default()
    };
    host.inner.reply_limited("systemd-run", reply);
    let installer = Installer::new(host.clone());
    let out = installer.install(&names(&["jq"])).await.unwrap();
    (host, out)
}

#[tokio::test]
async fn install_lists_runs_apt_hardens_and_reports_what_changed() {
    let (host, out) = install_jq().await;
    assert_eq!(out.content_type, CONTENT_TYPE_JSON);
    assert_eq!(
        json(&out.result),
        serde_json::json!({
            "installed": ["jq=1.6-2", "libjq1=1.6-2"],
            "exit_code": 0,
            "output_tail": "Setting up jq (1.6-2) ...\n",
        })
    );
    let lines = host.inner.lines();
    assert_eq!(lines.len(), 5, "{lines:#?}");
    assert_eq!(lines[0], DPKG);
    assert!(lines[1].starts_with("systemd-run --unit=magnet-install-1 "));
    assert!(lines[1].ends_with(" sh jq"));
    assert_eq!(lines[2..], [STRIP, CLEAR_LISTS, DPKG]);
    let timeout = host.inner.limits()[0].timeout;
    assert_eq!(timeout, Duration::from_secs(INSTALL_TIMEOUT_S));
}

#[tokio::test]
async fn a_failed_apt_is_a_result_and_the_strip_still_runs() {
    let host = AptHost::new();
    let reply = LimitedReply {
        status: 100,
        stdout: b"E: Unable to locate package nope\n".to_vec(),
        stderr: b"unit failed\n".to_vec(),
        ..LimitedReply::default()
    };
    host.inner.reply_limited("systemd-run", reply);
    let out = Installer::new(host.clone())
        .install(&names(&["nope"]))
        .await
        .unwrap();
    let v = json(&out.result);
    assert_eq!(v["exit_code"], 100);
    assert_eq!(
        v["output_tail"],
        "E: Unable to locate package nope\nunit failed\n"
    );
    assert_eq!(host.inner.lines()[2..4], [STRIP, CLEAR_LISTS]);
}

#[tokio::test]
async fn a_timed_out_install_stops_its_unit_and_the_strip_still_runs() {
    let host = AptHost::new();
    let reply = LimitedReply {
        hangs: true,
        ..LimitedReply::default()
    };
    host.inner.reply_limited("systemd-run", reply);
    let out = Installer::new(host.clone())
        .install(&names(&["jq"]))
        .await
        .unwrap();
    assert_eq!(json(&out.result)["exit_code"], serde_json::Value::Null);
    assert_eq!(
        host.inner.lines()[2..5],
        [
            "systemctl stop magnet-install-1.service",
            STRIP,
            CLEAR_LISTS
        ]
    );
}

#[tokio::test]
async fn a_failed_strip_is_an_error_and_the_lists_are_still_cleared() {
    let host = AptHost::new();
    host.inner.reply("find / -xdev", 1, "");
    let err = Installer::new(host.clone())
        .install(&names(&["jq"]))
        .await
        .unwrap_err();
    assert!(
        matches!(err, DesktopError::CommandFailed { status: 1, .. }),
        "{err:?}"
    );
    assert_eq!(host.inner.lines()[2..], [STRIP, CLEAR_LISTS]);
}

#[tokio::test]
async fn a_second_install_while_one_runs_is_refused_not_queued() {
    let host = AptHost::gated();
    let installer = Arc::new(Installer::new(host.clone()));
    let first = tokio::spawn({
        let installer = installer.clone();
        async move { installer.install(&names(&["jq"])).await }
    });
    let (started, release) = host.gate.as_ref().unwrap();
    started.notified().await;
    let err = installer.install(&names(&["curl"])).await.unwrap_err();
    assert_eq!(err, DesktopError::InstallRunning);
    assert_eq!(err.to_string(), "install_already_running");
    release.notify_one();
    first.await.unwrap().unwrap();
    release.notify_one();
    installer.install(&names(&["curl"])).await.unwrap();
    let units = host
        .inner
        .lines()
        .into_iter()
        .filter(|l| l.starts_with("systemd-run"));
    assert_eq!(units.count(), 2, "the refused install never ran");
}

/// A manager with `AGENT`'s desktop running on display 3.
async fn running(host: &Arc<AptHost>) -> (DesktopManager, tempfile::TempDir) {
    host.inner.reply("id -u", 0, "20001\n");
    host.inner.reply("systemctl is-active", 3, "");
    let home = tempfile::tempdir().unwrap();
    let cfg = DesktopConfig {
        home_root: home.path().to_str().unwrap().into(),
        ready_timeout: Duration::from_secs(1),
        ..DesktopConfig::default()
    };
    let m = DesktopManager::with_probe(host.clone(), cfg, FakeProbe::ready_after(0));
    let req = DesktopRequest {
        agent_id: AGENT.into(),
        kind: VmKind::Isolated,
        shared_enabled: false,
        display: 3,
    };
    m.ensure(&req).await.unwrap();
    (m, home)
}

#[tokio::test]
async fn agent_input_dispatches_install_after_its_display_and_control_checks() {
    let host = AptHost::new();
    let (m, _home) = running(&host).await;
    let bad = m.agent_input(AGENT, 3, "install", &names(&["sudo"])).await;
    assert!(matches!(bad, Err(DesktopError::InvalidArgument(_))));
    m.set_control(AGENT, true).unwrap();
    let held = m.agent_input(AGENT, 3, "install", &names(&["jq"])).await;
    assert_eq!(held, Err(DesktopError::ControlHeldByUser));
    m.set_control(AGENT, false).unwrap();
    let out = m
        .agent_input(AGENT, 3, "install", &names(&["jq"]))
        .await
        .unwrap();
    assert_eq!(json(&out.result)["installed"][0], "jq=1.6-2");
}

#[test]
fn the_root_unit_never_gets_the_agents_local_bin_on_its_path() {
    let ca = names(&["Environment=NODE_EXTRA_CA_CERTS=/ca.crt"]);
    for ca_env in [&[][..], &ca[..]] {
        let cmd = install_unit("magnet-install-1", &names(&["jq"]), ca_env);
        let path_entries: Vec<&String> = cmd
            .args
            .iter()
            .filter(|a| a.starts_with("Environment=PATH="))
            .collect();
        assert!(
            path_entries.iter().all(|a| !a.contains(".local/bin")),
            "{path_entries:?}"
        );
        assert!(
            !cmd.args.iter().any(|a| a.contains(".local/bin")),
            "{:?}",
            cmd.args
        );
    }
}

#[test]
fn the_vm_ca_environment_is_added_to_the_unit_only_when_given() {
    let packages = names(&["jq"]);
    let ca = names(&["Environment=NODE_EXTRA_CA_CERTS=/ca.crt"]);
    let with = install_unit("magnet-install-1", &packages, &ca);
    let without = install_unit("magnet-install-1", &packages, &[]);
    assert!(with.args.contains(&ca[0]));
    assert!(!without
        .args
        .iter()
        .any(|a| a.contains("NODE_EXTRA_CA_CERTS")));
    assert_eq!(
        with.args.len(),
        without.args.len() + 2,
        "--property and the value"
    );
}
