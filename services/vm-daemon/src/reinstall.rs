use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use guard_proto::vmdaemon::v1::{CheckPackagesResponse, PackageFailure, ReinstallPackagesResponse};
use tokio::sync::OwnedMutexGuard;

use crate::error::DesktopError;
use crate::host::{Host, Limited};
use crate::install::{
    is_package_name, task_failed, Installer, Run, DENIED_PACKAGES, INSTALL_MAX_PACKAGES,
};

pub const PACKAGES_MAX: usize = 200;
const REASON_INVALID: &str = "invalid_name";
const REASON_DENIED: &str = "denied";
const REASON_TIMEOUT: &str = "timeout";
const REASON_KILLED: &str = "killed";

struct Named {
    valid: Vec<String>,
    invalid: Vec<PackageFailure>,
}

struct Job {
    host: Arc<dyn Host>,
    base: u64,
    runs: u64,
}

fn failure(package: &str, reason: impl Into<String>) -> PackageFailure {
    PackageFailure {
        package: package.into(),
        reason: reason.into(),
    }
}

fn refusal(name: &str) -> Option<&'static str> {
    if !is_package_name(name) {
        Some(REASON_INVALID)
    } else if DENIED_PACKAGES.contains(&name) {
        Some(REASON_DENIED)
    } else {
        None
    }
}

fn sort_names(packages: &[String]) -> Result<Named, DesktopError> {
    if packages.len() > PACKAGES_MAX {
        let m = format!("at most {PACKAGES_MAX} packages");
        return Err(DesktopError::InvalidArgument(m));
    }
    let mut seen = HashSet::new();
    let (mut valid, mut invalid) = (Vec::new(), Vec::new());
    for name in packages.iter().filter(|n| seen.insert(n.as_str())) {
        match refusal(name) {
            Some(reason) => invalid.push(failure(name, reason)),
            None => valid.push(name.clone()),
        }
    }
    Ok(Named { valid, invalid })
}

fn split(valid: Vec<String>, installed: &HashSet<String>) -> (Vec<String>, Vec<String>) {
    valid.into_iter().partition(|name| installed.contains(name))
}

fn lister(host: &Arc<dyn Host>) -> Run {
    Run {
        host: Arc::clone(host),
        unit: String::new(),
    }
}

fn failure_reason(out: &Limited) -> Option<String> {
    if out.timed_out {
        return Some(REASON_TIMEOUT.into());
    }
    match out.status {
        Some(0) => None,
        Some(code) => Some(format!("exit {code}")),
        None => Some(REASON_KILLED.into()),
    }
}

pub async fn check(
    installer: &Installer,
    packages: &[String],
) -> Result<CheckPackagesResponse, DesktopError> {
    let named = sort_names(packages)?;
    let listing = lister(&installer.host).installed_names().await?;
    let (present, missing) = split(named.valid, &listing);
    Ok(CheckPackagesResponse {
        present,
        missing,
        invalid: named.invalid,
    })
}

pub async fn reinstall(
    installer: &Installer,
    packages: &[String],
) -> Result<ReinstallPackagesResponse, DesktopError> {
    let named = sort_names(packages)?;
    let Ok(running) = Arc::clone(&installer.running).try_lock_owned() else {
        tracing::warn!("reinstall refused: another install is running");
        return Err(DesktopError::InstallRunning);
    };
    let job = Job {
        host: Arc::clone(&installer.host),
        base: installer.counter.fetch_add(1, Ordering::SeqCst) + 1,
        runs: 0,
    };
    let task = tokio::spawn(job.guarded(named, running));
    task.await.unwrap_or_else(|e| Err(task_failed(&e)))
}

impl Job {
    async fn guarded(
        mut self,
        named: Named,
        running: OwnedMutexGuard<()>,
    ) -> Result<ReinstallPackagesResponse, DesktopError> {
        let out = self.reinstall(named).await;
        drop(running);
        out
    }

    async fn reinstall(&mut self, named: Named) -> Result<ReinstallPackagesResponse, DesktopError> {
        let listing = lister(&self.host).installed_names().await?;
        let (present, missing) = split(named.valid, &listing);
        let mut out = ReinstallPackagesResponse {
            installed: Vec::new(),
            present,
            failed: named.invalid,
        };
        if missing.is_empty() {
            return Ok(out);
        }
        let installed = self.install_all(&missing, &mut out).await;
        let hardened = lister(&self.host).harden().await;
        installed?;
        hardened?;
        Ok(out)
    }

    async fn install_all(
        &mut self,
        missing: &[String],
        out: &mut ReinstallPackagesResponse,
    ) -> Result<(), DesktopError> {
        for batch in missing.chunks(INSTALL_MAX_PACKAGES) {
            let Some(reason) = self.apt(batch).await? else {
                out.installed.extend_from_slice(batch);
                continue;
            };
            if let [package] = batch {
                out.failed.push(failure(package, reason));
                continue;
            }
            for package in batch {
                self.install_one(package, out).await?;
            }
        }
        Ok(())
    }

    async fn install_one(
        &mut self,
        package: &String,
        out: &mut ReinstallPackagesResponse,
    ) -> Result<(), DesktopError> {
        if lister(&self.host)
            .installed_names()
            .await?
            .contains(package)
        {
            out.installed.push(package.clone());
            return Ok(());
        }
        match self.apt(std::slice::from_ref(package)).await? {
            None => out.installed.push(package.clone()),
            Some(reason) => out.failed.push(failure(package, reason)),
        }
        Ok(())
    }

    async fn apt(&mut self, packages: &[String]) -> Result<Option<String>, DesktopError> {
        self.runs += 1;
        let run = Run {
            host: Arc::clone(&self.host),
            unit: format!("magnet-install-{}-{}", self.base, self.runs),
        };
        let reason = failure_reason(&run.run_apt(packages).await?);
        if let Some(reason) = &reason {
            tracing::warn!(unit = run.unit, reason, "reinstall apt unit failed");
        }
        Ok(reason)
    }
}
