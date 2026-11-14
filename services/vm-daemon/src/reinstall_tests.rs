//! Unit tests of `CheckPackages` and `ReinstallPackages`.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::{
    CheckPackagesRequest, CheckPackagesResponse, PackageFailure, ReinstallPackagesRequest,
};
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};

use crate::api::DesktopService;
use crate::desktop::{DesktopConfig, DesktopManager};
use crate::error::DesktopError;
use crate::host::{Cmd, FakeHost, Host, HostError, Limited, Limits, Output};
use crate::install::Installer;
use crate::install_tests::{names, AptHost, CLEAR_LISTS, STRIP};
use crate::keys::TrustedKeys;
use crate::keys_tests::cfg;
use crate::reinstall::{check, reinstall, PACKAGES_MAX};
use crate::token::Ledger;

/// What dpkg lists on every test host before apt runs: `status\tname\tprovides` lines. `oldpkg`
/// was removed but not purged, and is the only package providing `virt`.
const LISTING: &str = "installed\tbash\t\ninstalled\tjq\t\n\
    installed\tnodejs\tnodejs-dev, npm (= 10.9.2), nodejs-legacy:any\n\
    config-files\toldpkg\tvirt\n";
/// The listing of every package's status, name and what it provides.
const DPKG_NAMES: &str =
    "dpkg-query -W --showformat=${db:Status-Status}\\t${Package}\\t${Provides}\\n";
/// apt's exit status for a package it cannot install.
const APT_FAILED: i32 = 100;

/// A [`FakeHost`] listing [`LISTING`] whose apt unit exits [`APT_FAILED`] when it names a
/// package in `failing`, and runs into its timeout when it names one in `hanging`. A package a
/// successful apt unit names is listed from then on, providing what `provides` says.
#[derive(Default)]
struct PkgHost {
    inner: FakeHost,
    failing: Vec<&'static str>,
    hanging: Vec<&'static str>,
    provides: Vec<(&'static str, &'static str)>,
    listed: Mutex<String>,
}

impl PkgHost {
    fn new(failing: &[&'static str], hanging: &[&'static str]) -> Arc<Self> {
        Self::providing(failing, hanging, &[])
    }

    /// A host whose apt installs each `(package, provides)` of `provides` with that field.
    fn providing(
        failing: &[&'static str],
        hanging: &[&'static str],
        provides: &[(&'static str, &'static str)],
    ) -> Arc<Self> {
        Arc::new(Self {
            failing: failing.to_vec(),
            hanging: hanging.to_vec(),
            provides: provides.to_vec(),
            listed: Mutex::new(LISTING.into()),
            ..Self::default()
        })
    }

    /// The package lists of the apt units run so far, in order.
    fn apt_runs(&self) -> Vec<Vec<String>> {
        let units = self.inner.calls().into_iter();
        units
            .filter(|c| c.program == "systemd-run")
            .map(|c| packages_of(&c))
            .collect()
    }

    /// Lists `packages` as installed, with what they provide.
    fn install(&self, packages: &[String]) {
        let mut listed = self.listed.lock().unwrap();
        for name in packages {
            let found = self.provides.iter().find(|(p, _)| p == name);
            let provided = found.map_or("", |(_, field)| field);
            listed.extend(["installed\t", name.as_str(), "\t", provided, "\n"]);
        }
    }
}

/// The package names an apt unit installs: its arguments after `sh`.
fn packages_of(cmd: &Cmd) -> Vec<String> {
    let at = cmd.args.iter().position(|a| a == "sh").unwrap();
    cmd.args[at + 1..].to_vec()
}

#[async_trait]
impl Host for PkgHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        let out = self.inner.run(cmd).await?;
        if cmd.program != "dpkg-query" {
            return Ok(out);
        }
        let stdout = self.listed.lock().unwrap().clone();
        Ok(Output { status: 0, stdout })
    }

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        let out = self.inner.run_limited(cmd, limits).await?;
        let listed = packages_of(cmd);
        let mentions = |set: &[&str]| listed.iter().any(|n| set.contains(&n.as_str()));
        if mentions(&self.hanging) {
            return Ok(Limited {
                status: None,
                timed_out: true,
                ..out
            });
        }
        let status = if mentions(&self.failing) {
            APT_FAILED
        } else {
            self.install(&listed);
            0
        };
        Ok(Limited {
            status: Some(status),
            ..out
        })
    }

    fn exists(&self, path: &str) -> bool {
        self.inner.exists(path)
    }
}

fn failure(package: &str, reason: &str) -> PackageFailure {
    PackageFailure {
        package: package.into(),
        reason: reason.into(),
    }
}

/// `n` distinct valid package names that dpkg does not list.
fn missing(n: usize) -> Vec<String> {
    (0..n).map(|i| format!("pkg{i}")).collect()
}

#[tokio::test]
async fn check_sorts_names_into_present_missing_and_invalid_without_apt() {
    let host = PkgHost::new(&[], &[]);
    let installer = Installer::new(host.clone());
    let asked = names(&["jq", "curl", "sudo", "Bad", "jq"]);
    let out = check(&installer, &asked).await.unwrap();
    let expected = CheckPackagesResponse {
        present: names(&["jq"]),
        missing: names(&["curl"]),
        invalid: vec![failure("sudo", "denied"), failure("Bad", "invalid_name")],
    };
    assert_eq!(out, expected);
    assert_eq!(host.inner.lines(), [DPKG_NAMES]);
}

#[tokio::test]
async fn a_name_an_installed_package_provides_is_present() {
    let host = PkgHost::new(&[], &[]);
    let installer = Installer::new(host.clone());
    let asked = names(&["npm", "nodejs-legacy", "nodejs-dev", "corepack"]);
    let out = check(&installer, &asked).await.unwrap();
    assert_eq!(out.present, names(&["npm", "nodejs-legacy", "nodejs-dev"]));
    assert_eq!(out.missing, names(&["corepack"]));
    let out = reinstall(&installer, &names(&["npm"])).await.unwrap();
    assert_eq!(out.present, names(&["npm"]));
    assert_eq!(host.apt_runs(), Vec::<Vec<String>>::new());
}

#[tokio::test]
async fn a_package_or_provider_not_installed_is_missing_and_reinstalled() {
    let host = PkgHost::new(&[], &[]);
    let installer = Installer::new(host.clone());
    let asked = names(&["oldpkg", "virt"]);
    let out = check(&installer, &asked).await.unwrap();
    assert_eq!(out.present, Vec::<String>::new());
    assert_eq!(out.missing, asked);
    let out = reinstall(&installer, &asked).await.unwrap();
    assert_eq!(out.installed, asked);
    assert_eq!(host.apt_runs(), [asked]);
}

#[tokio::test]
async fn more_than_the_most_names_is_an_invalid_argument() {
    let host = PkgHost::new(&[], &[]);
    let installer = Installer::new(host.clone());
    let many = missing(PACKAGES_MAX + 1);
    let checked = check(&installer, &many).await.unwrap_err();
    assert!(matches!(checked, DesktopError::InvalidArgument(_)));
    let reinstalled = reinstall(&installer, &many).await.unwrap_err();
    assert!(matches!(reinstalled, DesktopError::InvalidArgument(_)));
    assert_eq!(host.inner.lines(), Vec::<String>::new());
    assert!(check(&installer, &missing(PACKAGES_MAX)).await.is_ok());
}

#[tokio::test]
async fn nothing_missing_runs_no_apt_and_reports_invalid_names() {
    let host = PkgHost::new(&[], &[]);
    let installer = Installer::new(host.clone());
    let asked = names(&["bash", "jq", "polkitd", "j"]);
    let out = reinstall(&installer, &asked).await.unwrap();
    assert_eq!(out.installed, Vec::<String>::new());
    assert_eq!(out.present, names(&["bash", "jq"]));
    let refused = vec![failure("polkitd", "denied"), failure("j", "invalid_name")];
    assert_eq!(out.failed, refused);
    assert_eq!(host.inner.lines(), [DPKG_NAMES]);
}

#[tokio::test]
async fn missing_packages_install_in_batches_of_ten_then_harden() {
    let host = PkgHost::new(&[], &[]);
    let installer = Installer::new(host.clone());
    let wanted = missing(23);
    let mut asked = wanted.clone();
    asked.push("jq".into());
    let out = reinstall(&installer, &asked).await.unwrap();
    assert_eq!(out.installed, wanted);
    assert_eq!(out.present, names(&["jq"]));
    let batches: Vec<Vec<String>> = wanted.chunks(10).map(<[String]>::to_vec).collect();
    assert_eq!(host.apt_runs(), batches);
    let lines = host.inner.lines();
    assert_eq!(lines[lines.len() - 2..], [STRIP, CLEAR_LISTS]);
    let units: Vec<&str> = lines.iter().filter_map(|l| l.split(' ').nth(1)).collect();
    assert!(units.contains(&"--unit=magnet-install-1-1"), "{units:?}");
    assert!(units.contains(&"--unit=magnet-install-1-3"), "{units:?}");
}

#[tokio::test]
async fn a_failed_batch_is_retried_one_package_at_a_time() {
    let host = PkgHost::new(&["pkg3"], &[]);
    let installer = Installer::new(host.clone());
    let wanted = missing(12);
    let out = reinstall(&installer, &wanted).await.unwrap();
    let mut expected = wanted.clone();
    expected.remove(3);
    assert_eq!(out.installed, expected);
    assert_eq!(out.failed, vec![failure("pkg3", "exit 100")]);
    let mut runs = vec![wanted[..10].to_vec()];
    runs.extend(wanted[..10].iter().map(|p| vec![p.clone()]));
    runs.push(wanted[10..].to_vec());
    assert_eq!(host.apt_runs(), runs);
    let lines = host.inner.lines();
    assert_eq!(lines[lines.len() - 2..], [STRIP, CLEAR_LISTS]);
}

#[tokio::test]
async fn a_retry_skips_a_name_a_package_installed_before_it_provides() {
    let host = PkgHost::providing(&["pkg5"], &[], &[("pkg0", "pkg1 (= 2.0)")]);
    let installer = Installer::new(host.clone());
    let wanted = missing(10);
    let out = reinstall(&installer, &wanted).await.unwrap();
    let mut expected = wanted.clone();
    expected.remove(5);
    assert_eq!(out.installed, expected);
    assert_eq!(out.failed, vec![failure("pkg5", "exit 100")]);
    let mut runs = vec![wanted.clone()];
    let retried = wanted.iter().filter(|p| p.as_str() != "pkg1");
    runs.extend(retried.map(|p| vec![p.clone()]));
    assert_eq!(host.apt_runs(), runs);
}

#[tokio::test]
async fn a_timed_out_package_is_reported_and_the_strip_still_runs() {
    let host = PkgHost::new(&[], &["pkg0"]);
    let installer = Installer::new(host.clone());
    let out = reinstall(&installer, &missing(1)).await.unwrap();
    assert_eq!(out.failed, vec![failure("pkg0", "timeout")]);
    assert_eq!(host.apt_runs().len(), 1, "a single package is not retried");
    let lines = host.inner.lines();
    let stop = "systemctl stop magnet-install-1-1.service";
    assert_eq!(lines[2..], [stop, STRIP, CLEAR_LISTS]);
}

#[tokio::test(start_paused = true)]
async fn a_reinstall_while_an_install_runs_is_refused_but_check_answers() {
    let host = AptHost::gated_through_strip();
    let installer = Arc::new(Installer::new(host.clone()));
    let first = tokio::spawn({
        let installer = installer.clone();
        async move { installer.install(&names(&["jq"])).await }
    });
    let (apt_started, apt_release) = host.gate.as_ref().unwrap();
    apt_started.notified().await;
    let err = reinstall(&installer, &names(&["curl"])).await.unwrap_err();
    assert_eq!(err, DesktopError::InstallRunning);
    assert!(check(&installer, &names(&["curl"])).await.is_ok());
    apt_release.notify_one();
    host.strip_gate.as_ref().unwrap().1.notify_one();
    first.await.unwrap().unwrap();
    let units = host.inner.lines().into_iter();
    let units = units.filter(|l| l.starts_with("systemd-run"));
    assert_eq!(units.count(), 1, "the refused reinstall never ran apt");
}

async fn serve(ca: &TestCa) -> u16 {
    let host = PkgHost::new(&[], &[]);
    let manager = Arc::new(DesktopManager::new(host, DesktopConfig::default()));
    let keys = Arc::new(TrustedKeys::new(None));
    let service = DesktopService::new(manager, keys, Arc::new(Ledger::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(ca, "spiffe://magnet.local/vm-daemon").server_tls())
        .unwrap()
        .add_service(service.into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    port
}

fn client(ca: &TestCa, port: u16, uri: &str) -> DesktopClient<Channel> {
    let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(cfg(ca, uri).client_tls(TEST_DNS_NAME))
        .unwrap()
        .connect_lazy();
    DesktopClient::new(channel)
}

#[tokio::test]
async fn only_the_computer_runtime_may_check_or_reinstall() {
    let ca = TestCa::new();
    let port = serve(&ca).await;
    let mut other = client(&ca, port, "spiffe://magnet.local/agent-runtime");
    let checked = CheckPackagesRequest {
        packages: names(&["jq"]),
    };
    let err = other.check_packages(checked.clone()).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::PermissionDenied);
    let asked = ReinstallPackagesRequest {
        packages: names(&["jq"]),
    };
    let err = other.reinstall_packages(asked).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::PermissionDenied);
    let mut runtime = client(&ca, port, "spiffe://magnet.local/computer-runtime");
    let out = runtime.check_packages(checked).await.unwrap().into_inner();
    assert_eq!(out.present, names(&["jq"]));
    let many = ReinstallPackagesRequest {
        packages: missing(PACKAGES_MAX + 1),
    };
    let err = runtime.reinstall_packages(many).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);
}
