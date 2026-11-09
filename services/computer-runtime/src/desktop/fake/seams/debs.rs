//! The fake daemon's local `.deb` reinstalls: scripted outcomes per package, `installed` by
//! default, and a log of every reinstall call, apt and deb alike, in order.

use std::collections::HashMap;

use super::super::{FakeDesktopDriver, FakePackages};
use crate::desktop::Reinstall;
use crate::packages::{DebEntry, FailedPackage};

/// The outcome of a deb nothing was scripted for.
const INSTALLED: &str = "installed";
/// The scripted outcome of a deb dpkg already has.
const PRESENT: &str = "present";

/// What the fake's deb reinstalls answer, and every reinstall call made.
#[derive(Debug, Default)]
pub(in crate::desktop) struct FakeDebs {
    /// Per package: `installed`, `present`, or the failure reason the daemon reports.
    outcomes: HashMap<String, String>,
    /// The debs of every `reinstall_local_debs` that ran, in order.
    calls: Vec<Vec<DebEntry>>,
    /// Every reinstall that ran, as its operation and package names, in order.
    log: Vec<(&'static str, Vec<String>)>,
}

impl FakeDebs {
    /// Logs a reinstall of `op` for `names`.
    pub(super) fn log(&mut self, op: &'static str, names: Vec<String>) {
        self.log.push((op, names));
    }

    /// The scripted outcome of `package`; [`INSTALLED`] when none was scripted.
    fn outcome(&self, package: &str) -> &str {
        self.outcomes.get(package).map_or(INSTALLED, String::as_str)
    }

    /// Answers `debs` by their scripted outcomes, recording the call; installed debs join
    /// `packages`' dpkg list.
    pub(super) fn reinstall(
        &mut self,
        packages: &mut FakePackages,
        debs: &[DebEntry],
    ) -> Reinstall {
        self.calls.push(debs.to_vec());
        let names = debs.iter().map(|d| d.package.clone()).collect();
        self.log("reinstall_local_debs", names);
        let mut out = Reinstall::default();
        for deb in debs {
            let package = deb.package.clone();
            match self.outcome(&package) {
                INSTALLED => {
                    packages.installed.insert(package.clone());
                    out.installed.push(package);
                }
                PRESENT => out.present.push(package),
                reason => out.failed.push(failure(package, reason)),
            }
        }
        out
    }
}

/// `package` failed with `reason`.
fn failure(package: String, reason: &str) -> FailedPackage {
    let reason = reason.to_owned();
    FailedPackage { package, reason }
}

impl FakeDesktopDriver {
    /// Makes every later deb reinstall of `package` answer `outcome`: `installed` (the
    /// default), `present`, or a failure reason such as `deb_missing`.
    pub fn script_deb(&self, package: &str, outcome: &str) {
        let mut d = self.debs.lock().unwrap();
        d.outcomes.insert(package.to_owned(), outcome.to_owned());
    }

    /// The debs of every `reinstall_local_debs` that ran so far, in order.
    #[must_use]
    pub fn deb_reinstalls(&self) -> Vec<Vec<DebEntry>> {
        self.debs.lock().unwrap().calls.clone()
    }

    /// Every apt and deb reinstall that ran so far, as `reinstall_packages` or
    /// `reinstall_local_debs` with its package names, in order.
    #[must_use]
    pub fn package_reinstalls(&self) -> Vec<(&'static str, Vec<String>)> {
        self.debs.lock().unwrap().log.clone()
    }
}
