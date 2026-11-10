//! Tests of `trust.rs`: the VM CA is installed below a temp root through a fake host, and only
//! a single valid PEM certificate is.

use std::path::{Path, PathBuf};

use super::{
    ca_env, certificate_pem, certificates_pem, install, install_extra, EXTRA_SOURCE_CA,
    INSTALLED_CA, MAX_EXTRA_CAS, SOURCE_CA,
};
use crate::host::FakeHost;

const CERT: &str = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ0FfVEVTVA==\nabc+/def=\n-----END CERTIFICATE-----\n";
const KEY: &str =
    "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----\n";

fn stage(root: &Path, content: &str) {
    let source = root.join(SOURCE_CA.trim_start_matches('/'));
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(source, content).unwrap();
}

const CERT_2: &str =
    "-----BEGIN CERTIFICATE-----\nMIIBtDCCAVqgAwIBAgIUTkVXX0NB\n-----END CERTIFICATE-----\n";

fn stage_extra(root: &Path, content: &str) {
    let source = root.join(EXTRA_SOURCE_CA.trim_start_matches('/'));
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(source, content).unwrap();
}

/// The `index`-th extra certificate file below `root`.
fn extra(root: &Path, index: usize) -> PathBuf {
    let dir = "usr/local/share/ca-certificates";
    root.join(format!("{dir}/magnet-extra-ca-{index}.crt"))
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

const BUNDLE_ENV: &str = "Environment=NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt";

#[tokio::test]
async fn the_environment_names_the_bundle_once_the_vm_ca_or_an_extra_ca_is_installed() {
    let root = tempfile::tempdir().unwrap();
    assert_eq!(ca_env(root.path()), Vec::<String>::new());
    stage(root.path(), CERT);
    install(&FakeHost::new(), root.path()).await;
    assert_eq!(ca_env(root.path()), [BUNDLE_ENV]);
    stage_extra(root.path(), CERT_2);
    install_extra(&FakeHost::new(), root.path()).await;
    assert_eq!(ca_env(root.path()), [BUNDLE_ENV]);
}

#[tokio::test]
async fn extra_cas_alone_get_the_environment_until_they_are_retracted() {
    let root = tempfile::tempdir().unwrap();
    stage_extra(root.path(), CERT_2);
    assert_eq!(install_extra(&FakeHost::new(), root.path()).await, 1);
    assert_eq!(ca_env(root.path()), [BUNDLE_ENV]);
    std::fs::remove_file(root.path().join(EXTRA_SOURCE_CA.trim_start_matches('/'))).unwrap();
    assert_eq!(install_extra(&FakeHost::new(), root.path()).await, 0);
    assert_eq!(ca_env(root.path()), Vec::<String>::new());
}

#[test]
fn only_the_certificate_block_survives_normalisation() {
    assert_eq!(
        certificate_pem(&format!("  {CERT}  ")).as_deref(),
        Some(CERT)
    );
    assert_eq!(certificate_pem(KEY), None);
}

#[test]
fn every_certificate_of_a_list_is_normalised_and_anything_else_is_refused() {
    let many = CERT.repeat(MAX_EXTRA_CAS + 1);
    assert_eq!(
        certificates_pem(&format!("\n{CERT}\n  {CERT_2}")),
        Some(vec![CERT.to_string(), CERT_2.to_string()])
    );
    for junk in [
        "",
        "  \n",
        KEY,
        &format!("{CERT}{KEY}"),
        &format!("{KEY}{CERT}"),
        &many,
    ] {
        assert_eq!(certificates_pem(junk), None, "{junk:?}");
    }
    let at_the_cap = CERT.repeat(MAX_EXTRA_CAS);
    assert_eq!(
        certificates_pem(&at_the_cap).map(|c| c.len()),
        Some(MAX_EXTRA_CAS)
    );
}

#[tokio::test]
async fn each_extra_certificate_is_installed_as_its_own_file_beside_the_vm_ca() {
    let root = tempfile::tempdir().unwrap();
    stage(root.path(), CERT);
    stage_extra(root.path(), &format!("{CERT_2}\n{CERT}"));
    assert!(install(&FakeHost::new(), root.path()).await);
    let host = FakeHost::new();
    assert_eq!(install_extra(&host, root.path()).await, 2);
    let read = |p: PathBuf| std::fs::read_to_string(p).unwrap();
    assert_eq!(read(extra(root.path(), 0)), CERT_2);
    assert_eq!(read(extra(root.path(), 1)), CERT);
    assert_eq!(read(installed(root.path())), CERT);
    assert_eq!(host.lines(), ["update-ca-certificates", "getent passwd"]);
}

#[tokio::test]
async fn a_shorter_list_drops_the_certificates_it_no_longer_has_with_a_fresh_bundle() {
    let root = tempfile::tempdir().unwrap();
    stage_extra(root.path(), &format!("{CERT}{CERT_2}"));
    assert_eq!(install_extra(&FakeHost::new(), root.path()).await, 2);
    stage_extra(root.path(), CERT_2);
    let host = FakeHost::new();
    assert_eq!(install_extra(&host, root.path()).await, 1);
    assert_eq!(
        std::fs::read_to_string(extra(root.path(), 0)).unwrap(),
        CERT_2
    );
    assert!(!extra(root.path(), 1).exists());
    assert_eq!(
        host.lines(),
        ["update-ca-certificates --fresh", "getent passwd"]
    );
}

#[tokio::test]
async fn a_missing_or_invalid_extra_file_retracts_only_the_extra_certificates() {
    let invalid = [
        KEY.to_string(),
        format!("{CERT}{KEY}"),
        format!("{CERT}trailing"),
    ];
    for content in std::iter::once(None).chain(invalid.iter().map(Some)) {
        let root = tempfile::tempdir().unwrap();
        stage(root.path(), CERT);
        stage_extra(root.path(), &format!("{CERT}{CERT_2}"));
        assert!(install(&FakeHost::new(), root.path()).await);
        assert_eq!(install_extra(&FakeHost::new(), root.path()).await, 2);
        match content {
            Some(c) => stage_extra(root.path(), c),
            None => std::fs::remove_file(root.path().join(EXTRA_SOURCE_CA.trim_start_matches('/')))
                .unwrap(),
        }
        let host = FakeHost::new();
        assert_eq!(install_extra(&host, root.path()).await, 0, "{content:?}");
        assert!(!extra(root.path(), 0).exists() && !extra(root.path(), 1).exists());
        assert_eq!(
            std::fs::read_to_string(installed(root.path())).unwrap(),
            CERT
        );
        assert_eq!(
            host.lines(),
            ["update-ca-certificates --fresh", "getent passwd"],
            "{content:?}"
        );
    }
}

#[tokio::test]
async fn without_extra_certificates_installed_or_staged_nothing_runs() {
    let root = tempfile::tempdir().unwrap();
    let host = FakeHost::new();
    assert_eq!(install_extra(&host, root.path()).await, 0);
    assert!(host.lines().is_empty(), "{:?}", host.lines());
}

#[tokio::test]
async fn a_failing_update_leaves_no_extra_certificate_installed() {
    let root = tempfile::tempdir().unwrap();
    stage_extra(root.path(), CERT);
    let host = FakeHost::new();
    host.reply("update-ca-certificates", 1, "");
    assert_eq!(install_extra(&host, root.path()).await, 0);
    assert!(!extra(root.path(), 0).exists());
}
