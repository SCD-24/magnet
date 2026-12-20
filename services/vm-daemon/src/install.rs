use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{Mutex, OwnedMutexGuard};
use tokio::task::JoinError;

use crate::desktop::{InputOutput, CONTENT_TYPE_JSON};
use crate::error::DesktopError;
use crate::host::{Cmd, Host, HostError, Limited, Limits};
use crate::netsetup::ip_allow_property;
use crate::shared::run_ok;
use crate::transport::EGRESS_PROXY_URL;
use crate::trust;

pub use token_verify::install::{INSTALL_MAX_PACKAGES, INSTALL_STOP_TIMEOUT_S, INSTALL_TIMEOUT_S};
const NAME_MIN_LEN: usize = 2;
const NAME_MAX_LEN: usize = 63;
pub const DENIED_PACKAGES: &[&str] = &[
    "sudo",
    "sudo-ldap",
    "doas",
    "opendoas",
    "policykit-1",
    "polkitd",
    "pkexec",
];
pub const INSTALL_OUTPUT_TAIL_BYTES: usize = 64 * 1024;
const INSTALL_STDERR_MAX_BYTES: usize = 4_096;
const INSTALL_UNIT_GRACE_S: u64 = 5;
const DPKG_FORMAT: &str = "--showformat=${Package}=${Version}\\n";
const DPKG_PROVIDES_FORMAT: &str = "--showformat=${db:Status-Status}\\t${Package}\\t${Provides}\\n";
const STATUS_INSTALLED: &str = "installed";
const STRIP_SUID_ARGS: &[&str] = &[
    "/", "-xdev", "-type", "f", "(", "-perm", "-4000", "-o", "-perm", "-2000", ")", "-exec",
    "chmod", "a-s", "{}", "+",
];
const CLEAR_LISTS_ARGS: &[&str] = &["/var/lib/apt/lists", "-mindepth", "1", "-delete"];

pub struct Installer {
    pub(crate) host: Arc<dyn Host>,
    pub(crate) running: Arc<Mutex<()>>,
    pub(crate) counter: AtomicU64,
}

pub(crate) struct Run {
    pub(crate) host: Arc<dyn Host>,
    pub(crate) unit: String,
}

pub(crate) fn is_package_name(name: &str) -> bool {
    let tail_ok = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || "+.-".contains(c);
    (NAME_MIN_LEN..=NAME_MAX_LEN).contains(&name.len())
        && name.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && name.chars().all(tail_ok)
}

fn line_names(line: &str) -> impl Iterator<Item = &str> {
    let (status, rest) = line.split_once('\t').unwrap_or((line, ""));
    let rest = if status == STATUS_INSTALLED { rest } else { "" };
    let (name, field) = rest.split_once('\t').unwrap_or((rest, ""));
    let provided = field.split(',').filter_map(|entry| {
        let entry = entry.split(['(', ' ']).find(|w| !w.is_empty())?;
        entry.split(':').next()
    });
    std::iter::once(name).chain(provided)
}

pub fn parse(args: &[String]) -> Result<Vec<String>, DesktopError> {
    let bad = |m: String| Err(DesktopError::InvalidArgument(m));
    if !(1..=INSTALL_MAX_PACKAGES).contains(&args.len()) {
        return bad(format!(
            "install takes 1 to {INSTALL_MAX_PACKAGES} packages"
        ));
    }
    let mut seen = HashSet::new();
    for name in args {
        if !is_package_name(name) {
            return bad("malformed package name".into());
        }
        if DENIED_PACKAGES.contains(&name.as_str()) {
            return bad(format!(
                "package {name} grants privileges and is never installed"
            ));
        }
        if !seen.insert(name.as_str()) {
            return bad(format!("package {name} is named twice"));
        }
    }
    Ok(args.to_vec())
}

fn logged(body: &str) -> String {
    format!(
        "log=/tmp/install.log\n\
         {{ {body}; }} >\"$log\" 2>&1\n\
         rc=$?\n\
         tail -c {INSTALL_OUTPUT_TAIL_BYTES} \"$log\"\n\
         exit $rc"
    )
}

fn proxy_opts() -> String {
    format!(
        "-o Acquire::http::Proxy={EGRESS_PROXY_URL} -o Acquire::https::Proxy={EGRESS_PROXY_URL}"
    )
}

fn apt_script() -> String {
    let o = proxy_opts();
    logged(&format!(
        "apt-get {o} update && apt-get {o} install -y --no-install-recommends -- \"$@\""
    ))
}

fn deb_script() -> String {
    let o = proxy_opts();
    logged(&format!(
        "apt-get {o} update && {{ dpkg -i \"$1\" || apt-get {o} install -f -y --no-install-recommends; }}"
    ))
}

fn unit_props() -> Vec<String> {
    vec![
        "PrivateTmp=yes".into(),
        "IPAddressDeny=any".into(),
        ip_allow_property(),
        "SocketBindDeny=any".into(),
        format!("RuntimeMaxSec={}", INSTALL_TIMEOUT_S + INSTALL_UNIT_GRACE_S),
        format!("TimeoutStopSec={INSTALL_STOP_TIMEOUT_S}"),
        "Environment=DEBIAN_FRONTEND=noninteractive".into(),
        format!("Environment=HTTP_PROXY={EGRESS_PROXY_URL} HTTPS_PROXY={EGRESS_PROXY_URL} http_proxy={EGRESS_PROXY_URL} https_proxy={EGRESS_PROXY_URL} NO_PROXY="),
    ]
}

#[must_use]
pub fn install_unit(unit: &str, packages: &[String], ca_env: &[String]) -> Cmd {
    unit_cmd(unit, apt_script(), packages, ca_env)
}

#[must_use]
pub(crate) fn deb_unit(unit: &str, copy: &str, ca_env: &[String]) -> Cmd {
    unit_cmd(unit, deb_script(), &[copy.to_string()], ca_env)
}

fn unit_cmd(unit: &str, script: String, args: &[String], ca_env: &[String]) -> Cmd {
    let mut cmd: Vec<String> = vec![
        format!("--unit={unit}"),
        "--collect".into(),
        "--quiet".into(),
        "--wait".into(),
        "--pipe".into(),
    ];
    for p in unit_props().into_iter().chain(ca_env.iter().cloned()) {
        cmd.push("--property".into());
        cmd.push(p);
    }
    cmd.extend(["--".into(), "/bin/sh".into(), "-c".into(), script]);
    cmd.push("sh".into());
    cmd.extend(args.iter().cloned());
    Cmd::new("systemd-run", cmd)
}

fn installed(before: &HashSet<String>, after: &HashSet<String>) -> Vec<String> {
    let mut new: Vec<String> = after.difference(before).cloned().collect();
    new.sort();
    new
}

fn install_result(installed: &[String], out: &Limited) -> Vec<u8> {
    let mut tail = String::from_utf8_lossy(&out.stdout).into_owned();
    tail.push_str(&String::from_utf8_lossy(&out.stderr));
    serde_json::json!({
        "installed": installed,
        "exit_code": out.status,
        "output_tail": tail,
    })
    .to_string()
    .into_bytes()
}

impl Installer {
    #[must_use]
    pub fn new(host: Arc<dyn Host>) -> Self {
        Self {
            host,
            running: Arc::new(Mutex::new(())),
            counter: AtomicU64::new(0),
        }
    }

    pub async fn install(&self, packages: &[String]) -> Result<InputOutput, DesktopError> {
        let Ok(running) = Arc::clone(&self.running).try_lock_owned() else {
            tracing::warn!("install refused: another install is running");
            return Err(DesktopError::InstallRunning);
        };
        let n = self.counter.fetch_add(1, Ordering::SeqCst) + 1;
        let run = Run {
            host: Arc::clone(&self.host),
            unit: format!("magnet-install-{n}"),
        };
        let task = tokio::spawn(run.guarded(packages.to_vec(), running));
        task.await.unwrap_or_else(|e| Err(task_failed(&e)))
    }

    #[cfg(test)]
    pub(crate) async fn idle(&self) {
        drop(self.running.lock().await);
    }
}

pub(crate) fn task_failed(e: &JoinError) -> DesktopError {
    tracing::error!(error = %e, "install task failed");
    DesktopError::Host(HostError(format!("install task failed: {e}")))
}

impl Run {
    async fn guarded(
        self,
        packages: Vec<String>,
        running: OwnedMutexGuard<()>,
    ) -> Result<InputOutput, DesktopError> {
        let out = self.install(&packages).await;
        drop(running);
        out
    }

    async fn install(&self, packages: &[String]) -> Result<InputOutput, DesktopError> {
        let before = self.package_versions().await?;
        let apt = self.run_apt(packages).await;
        let hardened = self.harden().await;
        let out = apt?;
        hardened?;
        let after = self.package_versions().await?;
        Ok(InputOutput {
            result: install_result(&installed(&before, &after), &out),
            content_type: CONTENT_TYPE_JSON,
        })
    }

    pub(crate) async fn run_apt(&self, packages: &[String]) -> Result<Limited, DesktopError> {
        let ca_env = trust::ca_env(Path::new("/"));
        self.run_unit(&install_unit(&self.unit, packages, &ca_env))
            .await
    }

    pub(crate) async fn run_deb(&self, copy: &str) -> Result<Limited, DesktopError> {
        let ca_env = trust::ca_env(Path::new("/"));
        self.run_unit(&deb_unit(&self.unit, copy, &ca_env)).await
    }

    async fn run_unit(&self, cmd: &Cmd) -> Result<Limited, DesktopError> {
        let unit = &self.unit;
        let limits = Limits {
            timeout: Duration::from_secs(INSTALL_TIMEOUT_S),
            max_stdout: INSTALL_OUTPUT_TAIL_BYTES,
            max_stderr: INSTALL_STDERR_MAX_BYTES,
        };
        let out = self.host.run_limited(cmd, &limits).await?;
        if out.timed_out {
            let unit = format!("{unit}.service");
            tracing::warn!(unit, "install timed out");
            let stop = Cmd::new("systemctl", ["stop", unit.as_str()]);
            if let Err(e) = run_ok(self.host.as_ref(), &stop).await {
                tracing::error!(unit, error = %e, "cannot stop the timed-out install unit");
            }
        }
        Ok(out)
    }

    pub(crate) async fn harden(&self) -> Result<(), DesktopError> {
        let strip = run_ok(
            self.host.as_ref(),
            &Cmd::new("find", STRIP_SUID_ARGS.iter().copied()),
        )
        .await;
        if let Err(e) = &strip {
            tracing::error!(error = %e, "cannot strip setuid/setgid bits after an install");
        }
        let lists = run_ok(
            self.host.as_ref(),
            &Cmd::new("find", CLEAR_LISTS_ARGS.iter().copied()),
        )
        .await;
        strip.and(lists)
    }

    pub(crate) async fn package_versions(&self) -> Result<HashSet<String>, DesktopError> {
        let listing = self.dpkg_query(DPKG_FORMAT).await?;
        Ok(listing.lines().map(str::to_string).collect())
    }

    pub(crate) async fn installed_names(&self) -> Result<HashSet<String>, DesktopError> {
        let listing = self.dpkg_query(DPKG_PROVIDES_FORMAT).await?;
        let names = listing.lines().flat_map(line_names);
        Ok(names
            .filter(|n| !n.is_empty())
            .map(str::to_string)
            .collect())
    }

    async fn dpkg_query(&self, format: &str) -> Result<String, DesktopError> {
        let cmd = Cmd::new("dpkg-query", ["-W", format]);
        let out = self.host.run(&cmd).await?;
        if !out.ok() {
            return Err(DesktopError::CommandFailed {
                cmd: cmd.line(),
                status: out.status,
            });
        }
        Ok(out.stdout)
    }
}
