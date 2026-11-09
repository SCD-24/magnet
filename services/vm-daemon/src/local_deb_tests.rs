//! Unit tests of `ReinstallLocalDebs`: the request and path refusals, the root copy and its
//! checks, the present skip, the install unit, and the copy cleanup.

use std::sync::Arc;

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{LocalDebRequest, PackageFailure, ReinstallPackagesResponse};

use crate::error::DesktopError;
use crate::host::{Cmd, FakeHost, Host, HostError, Limited, LimitedReply, Limits, Output};
use crate::install::Installer;
use crate::install_tests::{CLEAR_LISTS, STRIP};
use crate::local_deb::{reinstall, MAX_LOCAL_DEBS};
use crate::pkg_change::DEB_DIR;

const DEB: &str = "/home/agent-x1/dl/hello.deb";
const SHA: &str = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const FIELDS: &str = "Package: hello\nVersion: 2.10-3\n";
const QUERY: &str = "dpkg-query -W --showformat=${Version} ${Status}\\n hello";
const INSTALLED: &str = "2.10-3 install ok installed\n";

/// A [`FakeHost`] where [`DEB`] is a real regular file whose copy hashes to [`SHA`] and reads as
/// [`FIELDS`]; dpkg lists `hello` at its version from the start when `present`, or once an
/// install unit ran when `installs`.
struct DebHost {
    inner: FakeHost,
    present: bool,
    installs: bool,
}

impl DebHost {
    fn new() -> Arc<Self> {
        Self::with(false, true)
    }

    fn with(present: bool, installs: bool) -> Arc<Self> {
        let inner = FakeHost::new();
        inner.reply(&format!("readlink -e -- {DEB}"), 0, &format!("{DEB}\n"));
        inner.reply(&format!("stat -c %F:%s -- {DEB}"), 0, "regular file:9\n");
        inner.reply(
            &format!("stat -c %F:%s -- {DEB_DIR}/"),
            0,
            "regular file:9\n",
        );
        inner.reply("sha256sum -- ", 0, &format!("{SHA}  copy\n"));
        inner.reply("dpkg-deb -f", 0, FIELDS);
        Arc::new(Self {
            inner,
            present,
            installs,
        })
    }

    fn lines(&self) -> Vec<String> {
        self.inner.lines()
    }

    fn ran(&self, program: &str) -> Vec<Cmd> {
        let calls = self.inner.calls().into_iter();
        calls.filter(|c| c.program == program).collect()
    }

    /// The copies `dd` wrote, each of which must also have been removed.
    fn assert_copies_removed(&self) {
        let lines = self.lines();
        for dd in self.ran("dd") {
            let copy = dd.args[1].strip_prefix("of=").unwrap().to_string();
            assert!(copy.starts_with(&format!("{DEB_DIR}/")), "{copy}");
            let rm = format!("rm -f -- {copy}");
            assert!(lines.contains(&rm), "{copy} not removed: {lines:?}");
        }
    }
}

#[async_trait]
impl Host for DebHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        let out = self.inner.run(cmd).await?;
        let unit_ran = !self.ran("systemd-run").is_empty();
        if cmd.line() == QUERY && (self.present || (self.installs && unit_ran)) {
            let stdout = INSTALLED.into();
            return Ok(Output { status: 0, stdout });
        }
        Ok(out)
    }

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        self.inner.run_limited(cmd, limits).await
    }

    fn exists(&self, path: &str) -> bool {
        self.inner.exists(path)
    }
}

fn deb() -> LocalDebRequest {
    LocalDebRequest {
        package: "hello".into(),
        path: DEB.into(),
        sha256: SHA.into(),
        version: "2.10-3".into(),
    }
}

fn failed(reason: &str) -> ReinstallPackagesResponse {
    ReinstallPackagesResponse {
        failed: vec![PackageFailure {
            package: "hello".into(),
            reason: reason.into(),
        }],
        ..ReinstallPackagesResponse::default()
    }
}

async fn run_one(host: &Arc<DebHost>, deb: LocalDebRequest) -> ReinstallPackagesResponse {
    let installer = Installer::new(host.clone());
    let out = reinstall(&installer, &[deb]).await.unwrap();
    host.assert_copies_removed();
    out
}

/// A request refused before any file is touched: no command runs at all.
async fn assert_refused_early(deb: LocalDebRequest, reason: &str) {
    let host = DebHost::new();
    let mut expected = failed(reason);
    expected.failed[0].package.clone_from(&deb.package);
    assert_eq!(run_one(&host, deb).await, expected);
    assert_eq!(host.lines(), Vec::<String>::new());
}

/// A file refused by its checks: never copied, never installed, no hardening.
async fn assert_refused_file(host: &Arc<DebHost>, reason: &str) {
    assert_eq!(run_one(host, deb()).await, failed(reason));
    assert_eq!(host.ran("dd").len(), 0);
    assert_eq!(host.ran("systemd-run").len(), 0);
    assert!(!host.lines().contains(&STRIP.to_string()));
}

#[tokio::test]
async fn malformed_requests_are_refused_without_commands() {
    let denied = LocalDebRequest {
        package: "sudo".into(),
        ..deb()
    };
    assert_refused_early(denied, "denied").await;
    let bad_name = LocalDebRequest {
        package: "Hello".into(),
        ..deb()
    };
    assert_refused_early(bad_name, "invalid_name").await;
    for sha in [
        &SHA[1..],
        &SHA.to_ascii_uppercase(),
        &format!("{}g", &SHA[1..]),
    ] {
        let bad_sha = LocalDebRequest {
            sha256: sha.to_string(),
            ..deb()
        };
        assert_refused_early(bad_sha, "bad_request").await;
    }
    let no_version = LocalDebRequest {
        version: String::new(),
        ..deb()
    };
    assert_refused_early(no_version, "bad_request").await;
}

#[tokio::test]
async fn paths_outside_an_agent_home_are_refused() {
    let paths = [
        "hello.deb",
        "/root/hello.deb",
        "/home/agent-/hello.deb",
        "/home/agent-X1/hello.deb",
        "/home/agent-x1/",
        "/home/agent-x1/../agent-y/hello.deb",
        "/home/agent-x1/./hello.deb",
        "/home/agent-x1//hello.deb",
        "/home/agent-x1/a\nb.deb",
    ];
    for path in paths {
        let request = LocalDebRequest {
            path: path.into(),
            ..deb()
        };
        assert_refused_early(request, "bad_path").await;
    }
}

#[tokio::test]
async fn a_missing_file_is_deb_missing() {
    let host = DebHost::new();
    host.inner.reply(&format!("stat -c %F:%s -- {DEB}"), 1, "");
    assert_refused_file(&host, "deb_missing").await;
}

#[tokio::test]
async fn a_symlink_or_directory_is_not_a_regular_file() {
    for kind in ["symbolic link:20\n", "directory:4096\n"] {
        let host = DebHost::new();
        host.inner
            .reply(&format!("stat -c %F:%s -- {DEB}"), 0, kind);
        assert_refused_file(&host, "not_regular_file").await;
    }
}

#[tokio::test]
async fn a_file_over_one_gib_is_too_large() {
    let host = DebHost::new();
    let stat = format!("stat -c %F:%s -- {DEB}");
    host.inner
        .reply(&stat, 0, &format!("regular file:{}\n", (1u64 << 30) + 1));
    assert_refused_file(&host, "too_large").await;
}

#[tokio::test]
async fn a_symlinked_parent_is_refused_by_where_it_leads() {
    let inside = "/home/agent-x1/real/hello.deb\n";
    let outside = "/etc/hello.deb\n";
    for (real, reason) in [(inside, "not_regular_file"), (outside, "bad_path")] {
        let host = DebHost::new();
        host.inner.reply(&format!("readlink -e -- {DEB}"), 0, real);
        assert_refused_file(&host, reason).await;
    }
}

#[tokio::test]
async fn a_package_dpkg_has_at_the_version_is_present_without_a_copy() {
    let host = DebHost::with(true, true);
    let out = run_one(&host, deb()).await;
    let expected = ReinstallPackagesResponse {
        present: vec!["hello".into()],
        ..ReinstallPackagesResponse::default()
    };
    assert_eq!(out, expected);
    assert_eq!(host.ran("dd").len(), 0);
    assert!(!host.lines().contains(&STRIP.to_string()));
}

#[tokio::test]
async fn a_copy_with_another_hash_is_deb_changed_and_never_installed() {
    let host = DebHost::new();
    host.inner
        .reply("sha256sum -- ", 0, &format!("{}  copy\n", "0".repeat(64)));
    assert_eq!(run_one(&host, deb()).await, failed("deb_changed"));
    assert_eq!(host.ran("dd").len(), 1);
    assert_eq!(host.ran("systemd-run").len(), 0);
}

#[tokio::test]
async fn a_copy_of_another_package_or_version_is_deb_mismatch() {
    for fields in [
        "Package: hello\nVersion: 2.10-4\n",
        "Package: bye\nVersion: 2.10-3\n",
    ] {
        let host = DebHost::new();
        host.inner.reply("dpkg-deb -f", 0, fields);
        assert_eq!(run_one(&host, deb()).await, failed("deb_mismatch"));
        assert_eq!(host.ran("systemd-run").len(), 0);
    }
}

#[tokio::test]
async fn the_copy_is_root_private_and_checked_on_the_copy() {
    let host = DebHost::new();
    run_one(&host, deb()).await;
    let lines = host.lines();
    let dd = host.ran("dd").remove(0);
    let copy = dd.args[1].strip_prefix("of=").unwrap().to_string();
    assert_eq!(dd.args[0], format!("if={DEB}"));
    for flag in [
        "iflag=nofollow,nonblock",
        "oflag=nofollow",
        "conv=excl",
        "count=1025",
    ] {
        assert!(dd.args.contains(&flag.to_string()), "{flag}: {:?}", dd.args);
    }
    let mkdir = format!("install -d -m 0700 {DEB_DIR}");
    for line in [
        mkdir,
        format!("chmod 0600 -- {copy}"),
        format!("stat -c %F:%s -- {copy}"),
        format!("sha256sum -- {copy}"),
        format!("dpkg-deb -f {copy} Package Version"),
    ] {
        assert!(lines.contains(&line), "{line} missing: {lines:?}");
    }
}

#[tokio::test]
async fn a_good_deb_installs_from_the_copy_then_hardens() {
    let host = DebHost::new();
    let out = run_one(&host, deb()).await;
    let expected = ReinstallPackagesResponse {
        installed: vec!["hello".into()],
        ..ReinstallPackagesResponse::default()
    };
    assert_eq!(out, expected);
    let unit = host.ran("systemd-run").remove(0);
    let copy = host.ran("dd")[0].args[1]
        .strip_prefix("of=")
        .unwrap()
        .to_string();
    assert_eq!(
        unit.args.last(),
        Some(&copy),
        "dpkg gets the copy as \"$1\""
    );
    assert!(!unit.args.contains(&DEB.to_string()), "never the original");
    let script = &unit.args[unit.args.len() - 3];
    assert!(
        script.contains("update && { dpkg -i \"$1\" || apt-get"),
        "{script}"
    );
    assert!(
        script.contains("install -f -y --no-install-recommends; }"),
        "{script}"
    );
    assert!(unit.args.contains(&"--unit=magnet-install-1-1".to_string()));
    let lines = host.lines();
    let rm = format!("rm -f -- {copy}");
    assert_eq!(
        lines[lines.len() - 4..],
        [QUERY.into(), rm, STRIP.into(), CLEAR_LISTS.into()]
    );
}

#[tokio::test]
async fn a_failed_unit_or_a_missing_package_after_it_is_reported() {
    let host = DebHost::new();
    let reply = LimitedReply {
        status: 100,
        ..LimitedReply::default()
    };
    host.inner.reply_limited("systemd-run", reply);
    assert_eq!(run_one(&host, deb()).await, failed("exit 100"));
    assert!(
        host.lines().contains(&STRIP.to_string()),
        "hardened after a failure"
    );
    let host = DebHost::with(false, false);
    assert_eq!(run_one(&host, deb()).await, failed("not_installed"));
    assert!(host.lines().contains(&STRIP.to_string()));
}

#[tokio::test]
async fn more_than_ten_debs_is_an_invalid_argument() {
    let host = DebHost::new();
    let installer = Installer::new(host.clone());
    let many = vec![deb(); MAX_LOCAL_DEBS + 1];
    let err = reinstall(&installer, &many).await.unwrap_err();
    assert!(matches!(err, DesktopError::InvalidArgument(_)));
    assert_eq!(host.lines(), Vec::<String>::new());
}

#[tokio::test]
async fn a_reinstall_while_an_install_runs_is_refused() {
    let host = DebHost::new();
    let installer = Installer::new(host.clone());
    let held = Arc::clone(&installer.running).try_lock_owned().unwrap();
    let err = reinstall(&installer, &[deb()]).await.unwrap_err();
    assert_eq!(err, DesktopError::InstallRunning);
    assert_eq!(host.lines(), Vec::<String>::new());
    drop(held);
}
