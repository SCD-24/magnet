//! The `install` agent input (`computer@1:install_packages`): installs Debian packages as root.
//!
//! Agents never have root, so the daemon runs apt for them, one install at a time per VM, in a
//! transient systemd unit whose IP reaches loopback only: apt talks to the Egress Proxy relay
//! ([`EGRESS_PROXY_URL`]) and nothing else. Afterwards, whether apt succeeded, failed or timed
//! out, every setuid/setgid bit is stripped again exactly as the image build does, and the apt
//! lists are removed. The Policy Guard asks the user before any install token is minted.
//!
//! The install runs in a task of its own, not in the gRPC handler: hyper drops the handler when
//! the client resets the stream, and the strip must still run after that.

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
/// Shortest package name (`^[a-z0-9][a-z0-9+.-]{1,62}$`).
const NAME_MIN_LEN: usize = 2;
/// Longest package name (`^[a-z0-9][a-z0-9+.-]{1,62}$`).
const NAME_MAX_LEN: usize = 63;
/// Packages that hand out privileges; an install naming any of them is refused.
pub const DENIED_PACKAGES: &[&str] = &[
    "sudo",
    "sudo-ldap",
    "doas",
    "opendoas",
    "policykit-1",
    "polkitd",
    "pkexec",
];
/// Bytes of apt's combined output returned: the end of it, where the errors are.
pub const INSTALL_OUTPUT_TAIL_BYTES: usize = 64 * 1024;
/// Bytes of the `systemd-run` client's own stderr kept.
const INSTALL_STDERR_MAX_BYTES: usize = 4_096;
/// Seconds the unit's `RuntimeMaxSec` allows beyond the daemon's own timeout: a backstop in
/// case the daemon dies before it stops the unit.
const INSTALL_UNIT_GRACE_S: u64 = 5;
/// `dpkg-query` format of one installed package: `name=version`.
const DPKG_FORMAT: &str = "--showformat=${Package}=${Version}\\n";
/// `dpkg-query` format of one package, its status and the names it provides:
/// `status\tname\tprovides`.
const DPKG_PROVIDES_FORMAT: &str = "--showformat=${db:Status-Status}\\t${Package}\\t${Provides}\\n";
/// The `${db:Status-Status}` of an installed package (held ones included).
const STATUS_INSTALLED: &str = "installed";
/// Strips every setuid/setgid bit on the root filesystem; the image build runs the same `find`.
const STRIP_SUID_ARGS: &[&str] = &[
    "/", "-xdev", "-type", "f", "(", "-perm", "-4000", "-o", "-perm", "-2000", ")", "-exec",
    "chmod", "a-s", "{}", "+",
];
/// Removes everything under `/var/lib/apt/lists` (the image ships without lists).
const CLEAR_LISTS_ARGS: &[&str] = &["/var/lib/apt/lists", "-mindepth", "1", "-delete"];

/// Runs installs; at most one at a time.
pub struct Installer {
    pub(crate) host: Arc<dyn Host>,
    /// Held for the whole of one install by the task running it; a second one is refused,
    /// never queued.
    pub(crate) running: Arc<Mutex<()>>,
    /// Source of the per-run unit names.
    pub(crate) counter: AtomicU64,
}

/// One install, owned by the task that runs it.
pub(crate) struct Run {
    pub(crate) host: Arc<dyn Host>,
    /// The transient unit's name, without `.service`.
    pub(crate) unit: String,
}

/// Whether `name` matches `^[a-z0-9][a-z0-9+.-]{1,62}$`.
pub(crate) fn is_package_name(name: &str) -> bool {
    let tail_ok = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || "+.-".contains(c);
    (NAME_MIN_LEN..=NAME_MAX_LEN).contains(&name.len())
        && name.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && name.chars().all(tail_ok)
}

/// The package named by one `status\tname\tprovides` line of [`DPKG_PROVIDES_FORMAT`] and the
/// names it provides, or nothing when the package is not installed (removed but not purged,
/// unpacked, half-installed). A provided name drops its version (`npm (= 10.9.2)`) and arch
/// qualifier (`foo:any`).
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

/// Validates the arguments of an `install`: 1 to [`INSTALL_MAX_PACKAGES`] unique package names,
/// none on [`DENIED_PACKAGES`]. Checked here again, never trusted from the token.
///
/// # Errors
/// [`DesktopError::InvalidArgument`] naming what is wrong.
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

/// The `sh` script of a unit running `body`: its combined output goes to a log in the unit's
/// private `/tmp`, and only its tail is printed.
fn logged(body: &str) -> String {
    format!(
        "log=/tmp/install.log\n\
         {{ {body}; }} >\"$log\" 2>&1\n\
         rc=$?\n\
         tail -c {INSTALL_OUTPUT_TAIL_BYTES} \"$log\"\n\
         exit $rc"
    )
}

/// apt's options sending it through the Egress Proxy relay.
fn proxy_opts() -> String {
    format!(
        "-o Acquire::http::Proxy={EGRESS_PROXY_URL} -o Acquire::https::Proxy={EGRESS_PROXY_URL}"
    )
}

/// The script of an install. Package names arrive as `"$@"`, never as script text.
fn apt_script() -> String {
    let o = proxy_opts();
    logged(&format!(
        "apt-get {o} update && apt-get {o} install -y --no-install-recommends -- \"$@\""
    ))
}

/// The script of a local `.deb` install: dpkg installs the file `"$1"`, and when its
/// dependencies are missing apt installs them and finishes the configuration.
fn deb_script() -> String {
    let o = proxy_opts();
    logged(&format!(
        "apt-get {o} update && {{ dpkg -i \"$1\" || apt-get {o} install -f -y --no-install-recommends; }}"
    ))
}

/// The unit's properties: root and loopback IP only (as the agents' units on vsock), apt
/// non-interactive, a runtime backstop, and a bounded stop: systemd SIGKILLs what is left of apt
/// [`INSTALL_STOP_TIMEOUT_S`] after `systemctl stop`, so the strip never races apt.
fn unit_props() -> Vec<String> {
    vec![
        "PrivateTmp=yes".into(),
        "IPAddressDeny=any".into(),
        // Loopback plus the fake-IP pool, as one value made only of prefixes: in systemd 252
        // keywords like `localhost` are valid only as the whole value, so they cannot be mixed.
        ip_allow_property(),
        "SocketBindDeny=any".into(),
        format!("RuntimeMaxSec={}", INSTALL_TIMEOUT_S + INSTALL_UNIT_GRACE_S),
        format!("TimeoutStopSec={INSTALL_STOP_TIMEOUT_S}"),
        "Environment=DEBIAN_FRONTEND=noninteractive".into(),
        format!("Environment=HTTP_PROXY={EGRESS_PROXY_URL} HTTPS_PROXY={EGRESS_PROXY_URL} http_proxy={EGRESS_PROXY_URL} https_proxy={EGRESS_PROXY_URL} NO_PROXY="),
    ]
}

/// The `systemd-run` invocation of one install as root, with `ca_env` (the VM CA's environment,
/// empty when none) beside the unit's own. Public for the tests that pin it.
#[must_use]
pub fn install_unit(unit: &str, packages: &[String], ca_env: &[String]) -> Cmd {
    unit_cmd(unit, apt_script(), packages, ca_env)
}

/// The `systemd-run` invocation of one local `.deb` install (of root's `copy`) as root.
#[must_use]
pub(crate) fn deb_unit(unit: &str, copy: &str, ca_env: &[String]) -> Cmd {
    unit_cmd(unit, deb_script(), &[copy.to_string()], ca_env)
}

/// The `systemd-run` invocation running `script` with `args` as root.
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

/// The `name=version` lines new or changed between `before` and `after`, sorted.
fn installed(before: &HashSet<String>, after: &HashSet<String>) -> Vec<String> {
    let mut new: Vec<String> = after.difference(before).cloned().collect();
    new.sort();
    new
}

/// The JSON result of an install.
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
    /// An installer acting through `host` (as root).
    #[must_use]
    pub fn new(host: Arc<dyn Host>) -> Self {
        Self {
            host,
            running: Arc::new(Mutex::new(())),
            counter: AtomicU64::new(0),
        }
    }

    /// Installs `packages` (validated by [`parse`]) and reports what changed. apt failing or
    /// timing out is a result with its exit code, not an error; the setuid strip and list
    /// cleanup run in every case. The install runs in a detached task holding the
    /// single-install guard: dropping this future neither stops it nor frees the guard before
    /// the strip is done.
    ///
    /// # Errors
    /// [`DesktopError::InstallRunning`] while another install runs; a host error, or a failed
    /// package listing, setuid strip or cleanup; [`DesktopError::Host`] if the task panicked.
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

    /// Waits until no install runs.
    #[cfg(test)]
    pub(crate) async fn idle(&self) {
        drop(self.running.lock().await);
    }
}

/// The error of an install task that panicked or was cancelled.
pub(crate) fn task_failed(e: &JoinError) -> DesktopError {
    tracing::error!(error = %e, "install task failed");
    DesktopError::Host(HostError(format!("install task failed: {e}")))
}

impl Run {
    /// [`Self::install`], holding `running` until it is done.
    async fn guarded(
        self,
        packages: Vec<String>,
        running: OwnedMutexGuard<()>,
    ) -> Result<InputOutput, DesktopError> {
        let out = self.install(&packages).await;
        drop(running);
        out
    }

    /// Lists the packages, runs apt, hardens and lists them again.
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

    /// Runs the apt unit; see [`Self::run_unit`].
    pub(crate) async fn run_apt(&self, packages: &[String]) -> Result<Limited, DesktopError> {
        let ca_env = trust::ca_env(Path::new("/"));
        self.run_unit(&install_unit(&self.unit, packages, &ca_env))
            .await
    }

    /// Runs the unit installing root's `copy` of a local `.deb`; see [`Self::run_unit`].
    pub(crate) async fn run_deb(&self, copy: &str) -> Result<Limited, DesktopError> {
        let ca_env = trust::ca_env(Path::new("/"));
        self.run_unit(&deb_unit(&self.unit, copy, &ca_env)).await
    }

    /// Runs `cmd`, a unit named [`Self::unit`]; at the timeout the client is killed and the unit
    /// is stopped, which returns once systemd has killed apt (within the unit's `TimeoutStopSec`).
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

    /// Strips setuid/setgid bits and removes the apt lists; both run even if one fails.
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

    /// Every installed package as `name=version`.
    pub(crate) async fn package_versions(&self) -> Result<HashSet<String>, DesktopError> {
        let listing = self.dpkg_query(DPKG_FORMAT).await?;
        Ok(listing.lines().map(str::to_string).collect())
    }

    /// Every installed package name and every name an installed package provides.
    pub(crate) async fn installed_names(&self) -> Result<HashSet<String>, DesktopError> {
        let listing = self.dpkg_query(DPKG_PROVIDES_FORMAT).await?;
        let names = listing.lines().flat_map(line_names);
        Ok(names
            .filter(|n| !n.is_empty())
            .map(str::to_string)
            .collect())
    }

    /// The output of `dpkg-query -W` listing every package with `format`.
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
