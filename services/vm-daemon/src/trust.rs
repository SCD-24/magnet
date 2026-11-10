//! The VM CA: when the host staged a CA certificate on the config drive
//! (`/etc/magnet/magnet-ca.crt`), the daemon installs it into the guest's trust store at
//! startup, so git, curl, Node and Python trust what that CA signed. The desktop sessions and
//! package installs then get the three environment variables ([`ca_env`]) that point Node and
//! Python at the system bundle (with the extra CAs too), which the other tools read anyway. Browsers get it through each
//! agent user's NSS database and Chromium's policy ([`crate::browser_trust`]), and lose it there
//! when it is retracted.
//!
//! Nothing but a valid single PEM certificate is ever installed ([`certificate_pem`]); without
//! the file (no CA configured) or with an unusable one, nothing changes.
//!
//! A second, independent slot holds extra CAs ([`install_extra`]): `/etc/magnet/extra-ca.crt` may
//! carry several PEM certificates, each installed as its own file next to the VM CA, in the system
//! bundle and in the browsers. Without the file, or with an unusable one, only the extra CAs an
//! earlier boot installed are retracted; the VM CA is never touched by that slot.

use std::path::{Path, PathBuf};

use crate::browser_trust;
use crate::host::{Cmd, Host};
use crate::shared::run_ok;

/// The CA certificate on the config drive.
pub const SOURCE_CA: &str = "/etc/magnet/magnet-ca.crt";
/// Where the certificate is installed for `update-ca-certificates`.
pub const INSTALLED_CA: &str = "/usr/local/share/ca-certificates/magnet-vm-ca.crt";
/// The system bundle `update-ca-certificates` builds.
pub const SYSTEM_BUNDLE: &str = "/etc/ssl/certs/ca-certificates.crt";
/// Rebuilds the system bundle from the certificates installed for it.
const UPDATE_PROGRAM: &str = "update-ca-certificates";
/// [`UPDATE_PROGRAM`] flag that rebuilds the bundle from scratch, dropping removed certificates.
const UPDATE_FRESH: &str = "--fresh";
/// The extra CA certificates on the config drive: one or more PEM certificates, or absent.
pub const EXTRA_SOURCE_CA: &str = "/etc/magnet/extra-ca.crt";
/// Where extra certificates are installed for `update-ca-certificates`: `{prefix}{n}{suffix}`.
const EXTRA_CA_DIR: &str = "/usr/local/share/ca-certificates";
/// Name prefix of an installed extra certificate (the VM CA's file name does not match it).
const EXTRA_CA_PREFIX: &str = "magnet-extra-ca-";
/// Name suffix `update-ca-certificates` requires of a local certificate.
const EXTRA_CA_SUFFIX: &str = ".crt";
/// Most certificates taken from [`EXTRA_SOURCE_CA`]; a file with more is invalid. It bounds the
/// per-certificate steps of the browsers' cleanup too.
pub const MAX_EXTRA_CAS: usize = 32;
const BEGIN: &str = "-----BEGIN CERTIFICATE-----";
const END: &str = "-----END CERTIFICATE-----";
/// Marks any PEM block, so a second block (a private key above all) is told from a comment.
const ANY_BEGIN: &str = "-----BEGIN ";

/// `path` (absolute) below `root`.
pub(crate) fn under(root: &Path, path: &str) -> PathBuf {
    root.join(path.trim_start_matches('/'))
}

/// Installs the staged CA into the trust store below `root` (`/` in the daemon), running
/// `update-ca-certificates` through `host`, then into every existing agent user's browser trust
/// ([`browser_trust::install`]). Returns whether the CA is installed afterwards.
/// A missing or invalid certificate installs nothing and removes one installed by an earlier
/// boot, from the browsers too; a failing `update-ca-certificates` is logged and leaves nothing
/// installed, in the browsers either. Never panics.
pub async fn install(host: &dyn Host, root: &Path) -> bool {
    let target = under(root, INSTALLED_CA);
    let staged = std::fs::read_to_string(under(root, SOURCE_CA)).ok();
    let Some(cert) = staged.as_deref().and_then(certificate_pem) else {
        retract(host, root, &target, staged.is_some()).await;
        return false;
    };
    let written = target
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| std::fs::write(&target, cert));
    if let Err(e) = written {
        tracing::error!(error = %e, "cannot install the VM CA certificate");
        return false;
    }
    if let Err(e) = run_ok(host, &Cmd::new::<&str>(UPDATE_PROGRAM, [])).await {
        tracing::error!(error = %e, "update-ca-certificates failed: VM CA not installed");
        let _ = std::fs::remove_file(&target);
        browser_trust::retract(host, root).await;
        return false;
    }
    tracing::info!("VM CA certificate installed");
    browser_trust::install(host, root).await;
    true
}

/// Removes the certificate an earlier boot installed, and rebuilds the bundle and the browser
/// trust without it. `invalid` says the staged file exists but is unusable (logged).
async fn retract(host: &dyn Host, root: &Path, target: &Path, invalid: bool) {
    if invalid {
        tracing::warn!("{SOURCE_CA} is not a single PEM certificate: VM CA not installed");
    }
    if std::fs::remove_file(target).is_ok() {
        let fresh = Cmd::new(UPDATE_PROGRAM, [UPDATE_FRESH]);
        if let Err(e) = run_ok(host, &fresh).await {
            tracing::error!(error = %e, "cannot rebuild the bundle without the old VM CA");
        }
        browser_trust::retract(host, root).await;
    }
}

/// Installs the certificates of [`EXTRA_SOURCE_CA`] into the trust store below `root`, each as its
/// own file, rebuilds the bundle through `host`, then adds them to every existing agent user's
/// browser trust ([`browser_trust::install_extra`]). Returns how many are installed afterwards.
/// A missing or invalid file installs nothing and removes the extra certificates an earlier boot
/// installed (also a dropped one of a shorter list), the VM CA stays. Never panics.
pub async fn install_extra(host: &dyn Host, root: &Path) -> usize {
    let staged = std::fs::read_to_string(under(root, EXTRA_SOURCE_CA)).ok();
    let Some(certs) = staged.as_deref().and_then(certificates_pem) else {
        retract_extra(host, root, staged.is_some()).await;
        return 0;
    };
    let replaced = remove_extra_files(root);
    let paths = match write_extra(root, &certs) {
        Ok(paths) => paths,
        Err(e) => {
            tracing::error!(error = %e, "cannot install the extra CA certificates");
            drop_extra(host, root).await;
            return 0;
        }
    };
    let update = Cmd::new(UPDATE_PROGRAM, replaced.then_some(UPDATE_FRESH));
    if let Err(e) = run_ok(host, &update).await {
        tracing::error!(error = %e, "update-ca-certificates failed: extra CAs not installed");
        drop_extra(host, root).await;
        return 0;
    }
    tracing::info!(count = paths.len(), "extra CA certificates installed");
    browser_trust::install_extra(host, root, &paths).await;
    paths.len()
}

/// Removes the extra certificates an earlier boot installed, if any. `invalid` says the staged
/// file exists but is unusable (logged).
async fn retract_extra(host: &dyn Host, root: &Path, invalid: bool) {
    if invalid {
        tracing::warn!(
            "{EXTRA_SOURCE_CA} is not a list of PEM certificates: extra CAs not installed"
        );
    }
    if !extra_paths(root, Path::is_file).is_empty() {
        drop_extra(host, root).await;
    }
}

/// Removes every installed extra certificate, then rebuilds the bundle and the browser trust
/// without them.
async fn drop_extra(host: &dyn Host, root: &Path) {
    remove_extra_files(root);
    let fresh = Cmd::new(UPDATE_PROGRAM, [UPDATE_FRESH]);
    if let Err(e) = run_ok(host, &fresh).await {
        tracing::error!(error = %e, "cannot rebuild the bundle without the old extra CAs");
    }
    browser_trust::retract_extra(host, root).await;
}

/// Where the `index`-th extra certificate is installed below `root`.
fn extra_path(root: &Path, index: usize) -> PathBuf {
    let name = format!("{EXTRA_CA_PREFIX}{index}{EXTRA_CA_SUFFIX}");
    under(root, &format!("{EXTRA_CA_DIR}/{name}"))
}

/// The installed extra certificates below `root`, in order: the leading run of paths for which
/// `exists` holds (they are always written as `0..n`).
pub(crate) fn extra_paths(root: &Path, exists: impl Fn(&Path) -> bool) -> Vec<PathBuf> {
    let paths = (0..MAX_EXTRA_CAS).map(|i| extra_path(root, i));
    paths.take_while(|p| exists(p)).collect()
}

/// Deletes the installed extra certificates; whether there were any.
fn remove_extra_files(root: &Path) -> bool {
    let paths = extra_paths(root, Path::is_file);
    for path in &paths {
        drop(std::fs::remove_file(path));
    }
    !paths.is_empty()
}

/// Writes `certs` as the extra certificate files below `root`; returns their paths.
fn write_extra(root: &Path, certs: &[String]) -> std::io::Result<Vec<PathBuf>> {
    let paths: Vec<PathBuf> = (0..certs.len()).map(|i| extra_path(root, i)).collect();
    let dir = paths.first().and_then(|p| p.parent());
    dir.map_or(Ok(()), std::fs::create_dir_all)?;
    for (path, cert) in paths.iter().zip(certs) {
        std::fs::write(path, cert)?;
    }
    Ok(paths)
}

/// The unit property that points Node, Python and OpenSSL clients at the system bundle, which
/// holds the VM CA and every extra CA; Node adds every certificate of that file to its built-in
/// roots. Empty unless the VM CA or at least one extra CA is installed below `root`.
#[must_use]
pub fn ca_env(root: &Path) -> Vec<String> {
    let vm_ca = under(root, INSTALLED_CA).is_file();
    if !vm_ca && extra_paths(root, Path::is_file).is_empty() {
        return Vec::new();
    }
    vec![format!(
        "Environment=NODE_EXTRA_CA_CERTS={SYSTEM_BUNDLE} SSL_CERT_FILE={SYSTEM_BUNDLE} REQUESTS_CA_BUNDLE={SYSTEM_BUNDLE}"
    )]
}

/// The one PEM certificate in `text`, normalised, or `None` when `text` is anything else:
/// another or a second PEM block, text around the block, or a body that is not base64.
fn certificate_pem(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.trim().lines().map(str::trim).collect();
    let (first, rest) = lines.split_first()?;
    let (last, body) = rest.split_last()?;
    let b64 = |l: &&str| !l.is_empty() && l.bytes().all(is_base64);
    let valid = *first == BEGIN
        && *last == END
        && !body.is_empty()
        && body.iter().all(b64)
        && text.matches(ANY_BEGIN).count() == 1;
    valid.then(|| format!("{BEGIN}\n{}\n{END}\n", body.join("\n")))
}

/// Every certificate in `text`, each normalised ([`certificate_pem`]), or `None` when `text` is
/// empty, holds more than [`MAX_EXTRA_CAS`], or is anything but PEM certificates.
fn certificates_pem(text: &str) -> Option<Vec<String>> {
    let mut certs = Vec::new();
    let mut rest = text;
    while let Some(end) = rest.find(END) {
        let (block, tail) = rest.split_at(end + END.len());
        certs.push(certificate_pem(block)?);
        rest = tail;
    }
    let valid = rest.trim().is_empty() && (1..=MAX_EXTRA_CAS).contains(&certs.len());
    valid.then_some(certs)
}

fn is_base64(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')
}

#[cfg(test)]
#[path = "trust_tests.rs"]
mod tests;
