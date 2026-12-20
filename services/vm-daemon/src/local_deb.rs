use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use guard_proto::vmdaemon::v1::{LocalDebRequest, PackageFailure, ReinstallPackagesResponse};
use tokio::sync::OwnedMutexGuard;

use crate::error::DesktopError;
use crate::host::{Cmd, Host, Limited};
use crate::install::{is_package_name, task_failed, Installer, Run, DENIED_PACKAGES};
use crate::pkg_change::{DEB_DIR, MAX_DEB_BYTES};

pub const MAX_LOCAL_DEBS: usize = 10;
const HOME_PREFIX: &str = "/home/agent-";
const STATUS_INSTALLED: &str = "install ok installed";

static COPIES: AtomicU64 = AtomicU64::new(0);

struct Job {
    host: Arc<dyn Host>,
    base: u64,
    runs: u64,
}

enum Done {
    Installed,
    Present,
}

pub async fn reinstall(
    installer: &Installer,
    debs: &[LocalDebRequest],
) -> Result<ReinstallPackagesResponse, DesktopError> {
    if debs.len() > MAX_LOCAL_DEBS {
        let m = format!("at most {MAX_LOCAL_DEBS} local debs");
        return Err(DesktopError::InvalidArgument(m));
    }
    let Ok(running) = Arc::clone(&installer.running).try_lock_owned() else {
        tracing::warn!("local deb reinstall refused: another install is running");
        return Err(DesktopError::InstallRunning);
    };
    let job = Job {
        host: Arc::clone(&installer.host),
        base: installer.counter.fetch_add(1, Ordering::SeqCst) + 1,
        runs: 0,
    };
    let task = tokio::spawn(job.guarded(debs.to_vec(), running));
    task.await.unwrap_or_else(|e| Err(task_failed(&e)))
}

impl Job {
    async fn guarded(
        mut self,
        debs: Vec<LocalDebRequest>,
        running: OwnedMutexGuard<()>,
    ) -> Result<ReinstallPackagesResponse, DesktopError> {
        let out = self.reinstall(&debs).await;
        drop(running);
        out
    }

    async fn reinstall(
        &mut self,
        debs: &[LocalDebRequest],
    ) -> Result<ReinstallPackagesResponse, DesktopError> {
        let mut out = ReinstallPackagesResponse::default();
        for deb in debs {
            match self.one(deb).await {
                Ok(Done::Installed) => out.installed.push(deb.package.clone()),
                Ok(Done::Present) => out.present.push(deb.package.clone()),
                Err(reason) => out.failed.push(failure(deb, reason)),
            }
        }
        if self.runs > 0 {
            lister(&self.host).harden().await?;
        }
        Ok(out)
    }

    async fn one(&mut self, deb: &LocalDebRequest) -> Result<Done, String> {
        check_request(deb)?;
        let host = Arc::clone(&self.host);
        check_source(host.as_ref(), &deb.path).await?;
        if installed_at(host.as_ref(), deb).await {
            return Ok(Done::Present);
        }
        let n = COPIES.fetch_add(1, Ordering::SeqCst);
        let copy = format!("{DEB_DIR}/local-{}-{n}.deb", std::process::id());
        let done = self.install_copy(deb, &copy).await;
        remove(host.as_ref(), &copy).await;
        done.map(|()| Done::Installed)
    }

    async fn install_copy(&mut self, deb: &LocalDebRequest, copy: &str) -> Result<(), String> {
        let host = Arc::clone(&self.host);
        stage(host.as_ref(), &deb.path, copy).await?;
        check_copy(host.as_ref(), deb, copy).await?;
        self.runs += 1;
        let run = Run {
            host: Arc::clone(&host),
            unit: format!("magnet-install-{}-{}", self.base, self.runs),
        };
        let out = run.run_deb(copy).await.map_err(|e| e.to_string())?;
        if let Some(reason) = failure_reason(&out) {
            tracing::warn!(unit = run.unit, reason, "local deb unit failed");
            return Err(reason);
        }
        if !installed_at(host.as_ref(), deb).await {
            return Err("not_installed".into());
        }
        Ok(())
    }
}

fn failure(deb: &LocalDebRequest, reason: String) -> PackageFailure {
    PackageFailure {
        package: deb.package.clone(),
        reason,
    }
}

fn lister(host: &Arc<dyn Host>) -> Run {
    Run {
        host: Arc::clone(host),
        unit: String::new(),
    }
}

fn failure_reason(out: &Limited) -> Option<String> {
    if out.timed_out {
        return Some("timeout".into());
    }
    match out.status {
        Some(0) => None,
        Some(code) => Some(format!("exit {code}")),
        None => Some("killed".into()),
    }
}

fn check_request(deb: &LocalDebRequest) -> Result<(), String> {
    if !is_package_name(&deb.package) {
        return Err("invalid_name".into());
    }
    if DENIED_PACKAGES.contains(&deb.package.as_str()) {
        return Err("denied".into());
    }
    let hex = |c: char| c.is_ascii_digit() || ('a'..='f').contains(&c);
    if deb.sha256.len() != 64 || !deb.sha256.chars().all(hex) || deb.version.is_empty() {
        return Err("bad_request".into());
    }
    Ok(())
}

fn agent_home(path: &str) -> Option<&str> {
    let (id, tail) = path.strip_prefix(HOME_PREFIX)?.split_once('/')?;
    let id_ok = !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    let plain = |s: &str| !s.is_empty() && s != "." && s != "..";
    let tail_ok = tail.split('/').all(plain) && !path.chars().any(char::is_control);
    (id_ok && tail_ok).then(|| &path[..HOME_PREFIX.len() + id.len()])
}

async fn check_source(host: &dyn Host, path: &str) -> Result<(), String> {
    let home = agent_home(path).ok_or("bad_path")?;
    check_regular(host, path, "deb_missing").await?;
    let real = output(
        host,
        Cmd::new("readlink", ["-e", "--", path]),
        "deb_missing",
    )
    .await?;
    let real = real.trim_end_matches('\n');
    if real == path {
        return Ok(());
    }
    if Path::new(real).starts_with(home) {
        Err("not_regular_file".into())
    } else {
        Err("bad_path".into())
    }
}

async fn check_regular(host: &dyn Host, path: &str, missing: &str) -> Result<(), String> {
    let out = output(host, Cmd::new("stat", ["-c", "%F:%s", "--", path]), missing).await?;
    let (kind, size) = out.trim().rsplit_once(':').unwrap_or_default();
    if kind != "regular file" {
        return Err("not_regular_file".into());
    }
    match size.parse::<u64>() {
        Ok(n) if n <= MAX_DEB_BYTES => Ok(()),
        _ => Err("too_large".into()),
    }
}

pub(crate) async fn installed_at(host: &dyn Host, deb: &LocalDebRequest) -> bool {
    let format = "--showformat=${Version} ${Status}\\n";
    let cmd = Cmd::new("dpkg-query", ["-W", format, &deb.package]);
    let want = format!("{} {STATUS_INSTALLED}", deb.version);
    output(host, cmd, "")
        .await
        .is_ok_and(|out| out.trim_end_matches('\n') == want)
}

async fn stage(host: &dyn Host, src: &str, copy: &str) -> Result<(), String> {
    let mkdir = Cmd::new("install", ["-d", "-m", "0700", DEB_DIR]);
    output(host, mkdir, "copy_failed").await?;
    let dd = [
        format!("if={src}"),
        format!("of={copy}"),
        "bs=1M".into(),
        format!("count={}", (MAX_DEB_BYTES >> 20) + 1),
        "iflag=nofollow,nonblock".into(),
        "oflag=nofollow".into(),
        "conv=excl".into(),
        "status=none".into(),
    ];
    output(host, Cmd::new("dd", dd), "copy_failed").await?;
    output(host, Cmd::new("chmod", ["0600", "--", copy]), "copy_failed").await?;
    check_regular(host, copy, "copy_failed")
        .await
        .map_err(|_| "deb_changed".to_string())
}

async fn check_copy(host: &dyn Host, deb: &LocalDebRequest, copy: &str) -> Result<(), String> {
    let sums = output(host, Cmd::new("sha256sum", ["--", copy]), "copy_failed").await?;
    if sums.split_whitespace().next() != Some(deb.sha256.as_str()) {
        return Err("deb_changed".into());
    }
    let cmd = Cmd::new("dpkg-deb", ["-f", copy, "Package", "Version"]);
    let fields = output(host, cmd, "deb_mismatch").await?;
    let field = |k: &str| {
        fields
            .lines()
            .find_map(|l| l.strip_prefix(k))
            .map(str::trim)
    };
    let want = (Some(deb.package.as_str()), Some(deb.version.as_str()));
    if (field("Package:"), field("Version:")) != want {
        return Err("deb_mismatch".into());
    }
    Ok(())
}

async fn output(host: &dyn Host, cmd: Cmd, reason: &str) -> Result<String, String> {
    match host.run(&cmd).await {
        Ok(out) if out.ok() => Ok(out.stdout),
        Ok(out) => {
            tracing::debug!(
                cmd = cmd.program,
                status = out.status,
                reason,
                "local deb step"
            );
            Err(reason.into())
        }
        Err(e) => {
            tracing::warn!(cmd = cmd.program, error = %e, reason, "local deb step failed");
            Err(reason.into())
        }
    }
}

async fn remove(host: &dyn Host, copy: &str) {
    if output(host, Cmd::new("rm", ["-f", "--", copy]), "")
        .await
        .is_err()
    {
        tracing::warn!(copy, "cannot remove a local deb copy");
    }
}
