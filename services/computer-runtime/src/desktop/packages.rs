use std::time::Duration;

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{
    CheckPackagesRequest, LocalDebRequest, PackageFailure, ReinstallLocalDebsRequest,
    ReinstallPackagesRequest, ReinstallPackagesResponse,
};
use token_verify::install::{INSTALL_MAX_PACKAGES, INSTALL_STOP_BUDGET_S, INSTALL_TIMEOUT_S};
use tonic::Code;

use super::{deadline, GrpcDesktopDriver};
use crate::driver::{DriverError, VmSpec};
use crate::packages::{DebEntry, FailedPackage};

pub const CHECK_DEADLINE_S: u64 = 30;
pub const REINSTALL_PACKAGES_PER_CALL: usize = INSTALL_MAX_PACKAGES;
const APT_RUNS_PER_CALL: u64 = 1 + INSTALL_MAX_PACKAGES as u64;
const APT_RUN_MAX_S: u64 = INSTALL_TIMEOUT_S + INSTALL_STOP_BUDGET_S;
pub const REINSTALL_DEADLINE_S: u64 =
    APT_RUNS_PER_CALL * APT_RUN_MAX_S + deadline::INSTALL_DEADLINE_MARGIN_S;
const DEB_STAGE_ALLOWANCE_S: u64 = 60;
pub const MAX_PACKAGES_PER_CALL: usize = 200;
const INSTALL_RUNNING: &str = "install_already_running";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PackageCheck {
    pub present: Vec<String>,
    pub missing: Vec<String>,
    pub invalid: Vec<FailedPackage>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Reinstall {
    pub installed: Vec<String>,
    pub present: Vec<String>,
    pub failed: Vec<FailedPackage>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReinstallError {
    Busy,
    Driver(DriverError),
}

#[async_trait]
pub trait PackageDriver: Send + Sync {
    async fn check_packages(
        &self,
        vm: &VmSpec,
        packages: &[String],
    ) -> Result<PackageCheck, DriverError>;
    async fn reinstall_packages(
        &self,
        vm: &VmSpec,
        packages: &[String],
    ) -> Result<Reinstall, ReinstallError>;
    async fn reinstall_local_debs(
        &self,
        vm: &VmSpec,
        debs: &[DebEntry],
    ) -> Result<Reinstall, ReinstallError>;
}

fn deb_deadline_s(debs: usize) -> u64 {
    let per_deb = DEB_STAGE_ALLOWANCE_S + APT_RUN_MAX_S;
    debs as u64 * per_deb + deadline::INSTALL_DEADLINE_MARGIN_S
}

fn deb_request(d: &DebEntry) -> LocalDebRequest {
    LocalDebRequest {
        package: d.package.clone(),
        path: d.path.clone(),
        sha256: d.sha256.clone(),
        version: d.version.clone(),
    }
}

fn reinstalled(res: ReinstallPackagesResponse) -> Reinstall {
    Reinstall {
        installed: res.installed,
        present: res.present,
        failed: failures(res.failed),
    }
}

fn failures(list: Vec<PackageFailure>) -> Vec<FailedPackage> {
    list.into_iter()
        .map(|f| FailedPackage {
            package: f.package,
            reason: f.reason,
        })
        .collect()
}

fn status_error(s: &tonic::Status) -> DriverError {
    DriverError::new(format!("vm-daemon: {}", s.code()))
}

fn reinstall_error(s: &tonic::Status) -> ReinstallError {
    if s.code() == Code::FailedPrecondition && s.message() == INSTALL_RUNNING {
        return ReinstallError::Busy;
    }
    ReinstallError::Driver(status_error(s))
}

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
        Ok(reinstalled(res))
    }

    async fn reinstall_local_debs(
        &self,
        vm: &VmSpec,
        debs: &[DebEntry],
    ) -> Result<Reinstall, ReinstallError> {
        let mut client = self.client(vm).await.map_err(ReinstallError::Driver)?;
        let call = client.reinstall_local_debs(ReinstallLocalDebsRequest {
            debs: debs.iter().map(deb_request).collect(),
        });
        let deadline = Some(Duration::from_secs(deb_deadline_s(debs.len())));
        let Some(res) = deadline::within(deadline, call).await else {
            return Err(ReinstallError::Driver(elapsed("reinstall_local_debs")));
        };
        let res = res.map_err(|s| reinstall_error(&s))?.into_inner();
        Ok(reinstalled(res))
    }
}
