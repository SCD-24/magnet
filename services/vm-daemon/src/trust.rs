//! The VM CA: when the host staged a CA certificate on the config drive
//! (`/etc/magnet/magnet-ca.crt`), the daemon installs it into the guest's trust store at
//! startup, so git, curl, Node and Python trust what that CA signed. The desktop sessions and
//! package installs then get the three environment variables ([`ca_env`]) that point Node and
//! Python at the system bundle, which the other tools read anyway. Browsers get it through each
//! agent user's NSS database and Chromium's policy ([`crate::browser_trust`]), and lose it there
//! when it is retracted.
//!
//! Nothing but a valid single PEM certificate is ever installed ([`certificate_pem`]); without
//! the file (no CA configured) or with an unusable one, nothing changes.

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

/// The unit property that points Node and Python at the VM CA, when it is installed below
/// `root`; empty otherwise.
#[must_use]
pub fn ca_env(root: &Path) -> Vec<String> {
    if !under(root, INSTALLED_CA).is_file() {
        return Vec::new();
    }
    vec![format!(
        "Environment=NODE_EXTRA_CA_CERTS={INSTALLED_CA} SSL_CERT_FILE={SYSTEM_BUNDLE} REQUESTS_CA_BUNDLE={SYSTEM_BUNDLE}"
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

fn is_base64(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')
}

#[cfg(test)]
#[path = "trust_tests.rs"]
mod tests;
