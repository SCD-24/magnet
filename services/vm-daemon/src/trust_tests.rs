//! Tests of `trust.rs`: the VM CA is installed below a temp root through a fake host, and only
//! a single valid PEM certificate is.

use std::path::{Path, PathBuf};

use super::{ca_env, certificate_pem, install, INSTALLED_CA, SOURCE_CA};
use crate::host::FakeHost;

const CERT: &str = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ0FfVEVTVA==\nabc+/def=\n-----END CERTIFICATE-----\n";
const KEY: &str =
    "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----\n";

fn stage(root: &Path, content: &str) {
    let source = root.join(SOURCE_CA.trim_start_matches('/'));
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(source, content).unwrap();
}

fn installed(root: &Path) -> PathBuf {
    root.join(INSTALLED_CA.trim_start_matches('/'))
}

#[tokio::test]
async fn a_valid_certificate_is_installed_and_the_bundle_rebuilt() {
    let root = tempfile::tempdir().unwrap();
    stage(root.path(), &format!("\n{CERT}\n"));
    let host = FakeHost::new();
    assert!(install(&host, root.path()).await);
    assert_eq!(
        std::fs::read_to_string(installed(root.path())).unwrap(),
        CERT
    );
    assert_eq!(host.lines(), ["update-ca-certificates", "getent passwd"]);
}

#[tokio::test]
async fn a_missing_or_invalid_certificate_installs_nothing() {
    let junk = [
        "not a certificate".to_string(),
        KEY.to_string(),
        format!("{CERT}{KEY}"),
        format!("{KEY}{CERT}"),
        format!("{CERT}{CERT}"),
        format!("{CERT}trailing"),
        "-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n".to_string(),
        "-----BEGIN CERTIFICATE-----\n!!!\n-----END CERTIFICATE-----\n".to_string(),
    ];
    let missing = tempfile::tempdir().unwrap();
    for content in std::iter::once(None).chain(junk.iter().map(Some)) {
        let root = tempfile::tempdir().unwrap();
        content.inspect(|c| stage(root.path(), c));
        let host = FakeHost::new();
        assert!(!install(&host, root.path()).await, "{content:?}");
        assert!(!installed(root.path()).exists(), "{content:?}");
        assert!(host.lines().is_empty(), "{content:?}");
        assert_eq!(ca_env(root.path()), Vec::<String>::new());
    }
    assert!(!install(&FakeHost::new(), missing.path()).await);
}

#[tokio::test]
async fn a_failing_update_leaves_nothing_installed_not_even_an_earlier_browser_policy() {
    let root = tempfile::tempdir().unwrap();
    stage(root.path(), CERT);
    assert!(install(&FakeHost::new(), root.path()).await);
    let policy = root
        .path()
        .join(crate::browser_trust::POLICY_FILE.trim_start_matches('/'));
    assert!(policy.exists());
    let host = FakeHost::new();
    host.reply("update-ca-certificates", 1, "");
    assert!(!install(&host, root.path()).await);
    assert!(!installed(root.path()).exists());
    assert!(!policy.exists());
    assert_eq!(ca_env(root.path()), Vec::<String>::new());
}

#[tokio::test]
async fn a_certificate_that_is_gone_is_removed_with_a_fresh_bundle() {
    let root = tempfile::tempdir().unwrap();
    stage(root.path(), CERT);
    assert!(install(&FakeHost::new(), root.path()).await);
    std::fs::remove_file(root.path().join(SOURCE_CA.trim_start_matches('/'))).unwrap();
    let host = FakeHost::new();
    assert!(!install(&host, root.path()).await);
    assert!(!installed(root.path()).exists());
    assert_eq!(
        host.lines(),
        ["update-ca-certificates --fresh", "getent passwd"]
    );
}

#[tokio::test]
async fn the_environment_names_the_ca_only_once_installed() {
    let root = tempfile::tempdir().unwrap();
    assert_eq!(ca_env(root.path()), Vec::<String>::new());
    stage(root.path(), CERT);
    install(&FakeHost::new(), root.path()).await;
    assert_eq!(
        ca_env(root.path()),
        ["Environment=NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/magnet-vm-ca.crt SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt"]
    );
}

#[test]
fn only_the_certificate_block_survives_normalisation() {
    assert_eq!(
        certificate_pem(&format!("  {CERT}  ")).as_deref(),
        Some(CERT)
    );
    assert_eq!(certificate_pem(KEY), None);
}
