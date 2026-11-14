//! `CheckPackages` and `ReinstallPackages`: the packages on the user's approved list, checked
//! against dpkg and installed again when missing (for example on a VM rebuilt from the image).
//!
//! A check only lists packages: it never runs apt and never waits for an install. A reinstall
//! holds the single-install guard of the [`Installer`] for the whole call and runs apt through
//! the same root unit as the `install` input, in batches of at most [`INSTALL_MAX_PACKAGES`]; a
//! failed batch is retried one package at a time. The setuid strip and apt list cleanup run after
//! apt, also when it fails. Like an install, a reinstall runs in a task of its own, so a client
//! reset never skips the strip.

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

/// Most package names one check or reinstall names.
pub const PACKAGES_MAX: usize = 200;
/// Reason of a name that does not match `^[a-z0-9][a-z0-9+.-]{1,62}$`.
const REASON_INVALID: &str = "invalid_name";
/// Reason of a name on [`DENIED_PACKAGES`].
const REASON_DENIED: &str = "denied";
/// Reason of a package whose apt unit ran into its timeout.
const REASON_TIMEOUT: &str = "timeout";
/// Reason of a package whose apt unit was killed by a signal.
const REASON_KILLED: &str = "killed";

/// The names of one request: the valid ones (unique, in request order) and the refused ones.
struct Named {
    valid: Vec<String>,
    invalid: Vec<PackageFailure>,
}

/// A reinstall, owned by the task that runs it.
struct Job {
    host: Arc<dyn Host>,
    /// The installer's run number of this reinstall; each apt unit adds its own count.
    base: u64,
    /// apt units started so far.
    runs: u64,
}

fn failure(package: &str, reason: impl Into<String>) -> PackageFailure {
    PackageFailure {
        package: package.into(),
        reason: reason.into(),
    }
}

/// Why `name` is never checked or installed, if it is not.
fn refusal(name: &str) -> Option<&'static str> {
    if !is_package_name(name) {
        Some(REASON_INVALID)
    } else if DENIED_PACKAGES.contains(&name) {
        Some(REASON_DENIED)
    } else {
        None
    }
}

/// Sorts `packages` into valid and refused names; repeated names count once.
///
/// # Errors
/// [`DesktopError::InvalidArgument`] for more than [`PACKAGES_MAX`] names.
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

/// Splits `valid` into the names `installed` (installed and provided names) holds and the others.
fn split(valid: Vec<String>, installed: &HashSet<String>) -> (Vec<String>, Vec<String>) {
    valid.into_iter().partition(|name| installed.contains(name))
}

/// A run that only lists packages or hardens; it starts no unit, so it has no unit name.
fn lister(host: &Arc<dyn Host>) -> Run {
    Run {
        host: Arc::clone(host),
        unit: String::new(),
    }
}

/// Why an apt unit failed, or `None` when it exited 0.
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

/// Which of `packages` dpkg lists as installed or provided by an installed package. Never runs
/// apt and takes no install guard.
///
/// # Errors
/// [`DesktopError::InvalidArgument`] for more than [`PACKAGES_MAX`] names; a failed listing.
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

/// Installs those of `packages` that dpkg does not list, holding the installer's guard until
/// the strip is done; apt runs not at all when nothing is missing.
///
/// # Errors
/// [`DesktopError::InvalidArgument`] for more than [`PACKAGES_MAX`] names;
/// [`DesktopError::InstallRunning`] while an install runs; a host error, or a failed listing,
/// setuid strip or cleanup; [`DesktopError::Host`] if the task panicked.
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
    /// [`Self::reinstall`], holding `running` until it is done.
    async fn guarded(
        mut self,
        named: Named,
        running: OwnedMutexGuard<()>,
    ) -> Result<ReinstallPackagesResponse, DesktopError> {
        let out = self.reinstall(named).await;
        drop(running);
        out
    }

    /// Lists the packages, installs the missing ones and hardens when apt ran.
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

    /// Installs `missing` in batches; a failed batch is retried one package at a time, skipping
    /// a name that an installed package provides by then.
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

    /// Installs `package` alone and records how that went. A `package` that dpkg lists by now,
    /// for example provided by a package of an earlier retry, counts as installed without apt.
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

    /// Runs one apt unit for `packages`; returns why it failed, if it did.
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
