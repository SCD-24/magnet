use std::collections::HashMap;

use super::super::{FakeDesktopDriver, FakePackages};
use crate::desktop::Reinstall;
use crate::packages::{DebEntry, FailedPackage};

const INSTALLED: &str = "installed";
const PRESENT: &str = "present";

#[derive(Debug, Default)]
pub(in crate::desktop) struct FakeDebs {
    outcomes: HashMap<String, String>,
    calls: Vec<Vec<DebEntry>>,
    log: Vec<(&'static str, Vec<String>)>,
}

impl FakeDebs {
    pub(super) fn log(&mut self, op: &'static str, names: Vec<String>) {
        self.log.push((op, names));
    }

    fn outcome(&self, package: &str) -> &str {
        self.outcomes.get(package).map_or(INSTALLED, String::as_str)
    }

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

fn failure(package: String, reason: &str) -> FailedPackage {
    let reason = reason.to_owned();
    FailedPackage { package, reason }
}

impl FakeDesktopDriver {
    pub fn script_deb(&self, package: &str, outcome: &str) {
        let mut d = self.debs.lock().unwrap();
        d.outcomes.insert(package.to_owned(), outcome.to_owned());
    }

    #[must_use]
    pub fn deb_reinstalls(&self) -> Vec<Vec<DebEntry>> {
        self.debs.lock().unwrap().calls.clone()
    }

    #[must_use]
    pub fn package_reinstalls(&self) -> Vec<(&'static str, Vec<String>)> {
        self.debs.lock().unwrap().log.clone()
    }
}
