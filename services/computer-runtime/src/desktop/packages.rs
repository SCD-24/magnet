//! The seam to the VM daemon's package RPCs: `CheckPackages` (read-only) and
//! `ReinstallPackages`. `GrpcDesktopDriver` implements it over mTLS; `FakeDesktopDriver` is the
//! in-memory test double.

use std::time::Duration;

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{CheckPackagesRequest, PackageFailure, ReinstallPackagesRequest};
use token_verify::install::{INSTALL_MAX_PACKAGES, INSTALL_STOP_BUDGET_S, INSTALL_TIMEOUT_S};
use tonic::Code;

use super::{deadline, GrpcDesktopDriver};
use crate::driver::{DriverError, VmSpec};
use crate::packages::FailedPackage;

/// Seconds a `CheckPackages` call may take: it only lists dpkg's database.
pub const CHECK_DEADLINE_S: u64 = 30;
/// Names the runtime sends per `ReinstallPackages` call: one daemon apt batch, so a call's
/// worst case is bounded and [`REINSTALL_DEADLINE_S`] covers it.
pub const REINSTALL_PACKAGES_PER_CALL: usize = INSTALL_MAX_PACKAGES;
/// Most apt runs one call makes: the batch, then, when it failed, each of its names alone.
const APT_RUNS_PER_CALL: u64 = 1 + INSTALL_MAX_PACKAGES as u64;
/// Longest one apt run takes: the daemon's install timeout, then the stop of its timed-out unit.
const APT_RUN_MAX_S: u64 = INSTALL_TIMEOUT_S + INSTALL_STOP_BUDGET_S;
/// Seconds a `ReinstallPackages` call of [`REINSTALL_PACKAGES_PER_CALL`] names may take: every
/// apt run at its worst, then the listing, strip, cleanup and answer
/// ([`deadline::INSTALL_DEADLINE_MARGIN_S`]): 11 × (600 + 20) + 110 = 6930 s.
pub const REINSTALL_DEADLINE_S: u64 =
    APT_RUNS_PER_CALL * APT_RUN_MAX_S + deadline::INSTALL_DEADLINE_MARGIN_S;
/// Most package names one daemon call accepts; more answer `INVALID_ARGUMENT`.
pub const MAX_PACKAGES_PER_CALL: usize = 200;
/// The daemon's refusal message while another install runs.
const INSTALL_RUNNING: &str = "install_already_running";

/// What `CheckPackages` reported.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PackageCheck {
    /// Valid names dpkg lists as installed.
    pub present: Vec<String>,
    /// Valid names dpkg does not list.
    pub missing: Vec<String>,
    /// Names never checked, with the reason (`invalid_name` or `denied`).
    pub invalid: Vec<FailedPackage>,
}

/// What `ReinstallPackages` reported.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Reinstall {
    /// Missing names apt installed now.
    pub installed: Vec<String>,
    /// Names that were already installed.
    pub present: Vec<String>,
    /// Names not installed, with the reason.
    pub failed: Vec<FailedPackage>,
}

/// Why a reinstall did not run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReinstallError {
    /// Another install runs in the VM (`FAILED_PRECONDITION` `install_already_running`).
    Busy,
    /// The daemon could not be reached or failed.
    Driver(DriverError),
}

/// Checks and reinstalls Debian packages inside a VM. At most [`MAX_PACKAGES_PER_CALL`] names
/// per call.
#[async_trait]
pub trait PackageDriver: Send + Sync {
    /// Which of `packages` are installed in `vm`. Read-only.
    async fn check_packages(
        &self,
        vm: &VmSpec,
        packages: &[String],
    ) -> Result<PackageCheck, DriverError>;
    /// Installs those of `packages` missing from `vm`.
    async fn reinstall_packages(
        &self,
        vm: &VmSpec,
        packages: &[String],
    ) -> Result<Reinstall, ReinstallError>;
}

/// The daemon's failures as [`FailedPackage`]s.
fn failures(list: Vec<PackageFailure>) -> Vec<FailedPackage> {
    list.into_iter()
        .map(|f| FailedPackage {
            package: f.package,
            reason: f.reason,
        })
        .collect()
}

/// A `vm-daemon: <code>` driver error.
fn status_error(s: &tonic::Status) -> DriverError {
    DriverError::new(format!("vm-daemon: {}", s.code()))
}

/// [`ReinstallError::Busy`] for the daemon's `install_already_running`, else a driver error.
fn reinstall_error(s: &tonic::Status) -> ReinstallError {
    if s.code() == Code::FailedPrecondition && s.message() == INSTALL_RUNNING {
        return ReinstallError::Busy;
    }
    ReinstallError::Driver(status_error(s))
}

/// The error of a call that passed its deadline.
fn elapsed(rpc: &str) -> DriverError {
    DriverError::new(format!("vm-daemon: {rpc} deadline exceeded"))
}

#[async_trait]
impl PackageDriver for GrpcDesktopDriver {
    async fn check_packages(
        &self,
        vm: &VmSpec,
        packages: &[String],
    ) -> Result<PackageCheck, DriverError> {
        let mut client = self.client(vm).await?;
        let call = client.check_packages(CheckPackagesRequest {
            packages: packages.to_vec(),
        });
        let deadline = Some(Duration::from_secs(CHECK_DEADLINE_S));
        let res = deadline::within(deadline, call)
            .await
            .ok_or_else(|| elapsed("check"))?
            .map_err(|s| status_error(&s))?
            .into_inner();
        Ok(PackageCheck {
            present: res.present,
            missing: res.missing,
            invalid: failures(res.invalid),
        })
    }

    async fn reinstall_packages(
        &self,
        vm: &VmSpec,
        packages: &[String],
    ) -> Result<Reinstall, ReinstallError> {
        let mut client = self.client(vm).await.map_err(ReinstallError::Driver)?;
        let call = client.reinstall_packages(ReinstallPackagesRequest {
            packages: packages.to_vec(),
        });
        let deadline = Some(Duration::from_secs(REINSTALL_DEADLINE_S));
        let Some(res) = deadline::within(deadline, call).await else {
            return Err(ReinstallError::Driver(elapsed("reinstall")));
        };
        let res = res.map_err(|s| reinstall_error(&s))?.into_inner();
        Ok(Reinstall {
            installed: res.installed,
            present: res.present,
            failed: failures(res.failed),
        })
    }
}
