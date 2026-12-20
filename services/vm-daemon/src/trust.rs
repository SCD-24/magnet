use std::path::{Path, PathBuf};

use crate::browser_trust;
use crate::host::{Cmd, Host};
use crate::shared::run_ok;

pub const SOURCE_CA: &str = "/etc/magnet/magnet-ca.crt";
pub const INSTALLED_CA: &str = "/usr/local/share/ca-certificates/magnet-vm-ca.crt";
pub const SYSTEM_BUNDLE: &str = "/etc/ssl/certs/ca-certificates.crt";
const UPDATE_PROGRAM: &str = "update-ca-certificates";
const UPDATE_FRESH: &str = "--fresh";
pub const EXTRA_SOURCE_CA: &str = "/etc/magnet/extra-ca.crt";
const EXTRA_CA_DIR: &str = "/usr/local/share/ca-certificates";
const EXTRA_CA_PREFIX: &str = "magnet-extra-ca-";
const EXTRA_CA_SUFFIX: &str = ".crt";
pub const MAX_EXTRA_CAS: usize = 32;
const BEGIN: &str = "-----BEGIN CERTIFICATE-----";
const END: &str = "-----END CERTIFICATE-----";
const ANY_BEGIN: &str = "-----BEGIN ";

pub(crate) fn under(root: &Path, path: &str) -> PathBuf {
    root.join(path.trim_start_matches('/'))
}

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

async fn drop_extra(host: &dyn Host, root: &Path) {
    remove_extra_files(root);
    let fresh = Cmd::new(UPDATE_PROGRAM, [UPDATE_FRESH]);
    if let Err(e) = run_ok(host, &fresh).await {
        tracing::error!(error = %e, "cannot rebuild the bundle without the old extra CAs");
    }
    browser_trust::retract_extra(host, root).await;
}

fn extra_path(root: &Path, index: usize) -> PathBuf {
    let name = format!("{EXTRA_CA_PREFIX}{index}{EXTRA_CA_SUFFIX}");
    under(root, &format!("{EXTRA_CA_DIR}/{name}"))
}

pub(crate) fn extra_paths(root: &Path, exists: impl Fn(&Path) -> bool) -> Vec<PathBuf> {
    let paths = (0..MAX_EXTRA_CAS).map(|i| extra_path(root, i));
    paths.take_while(|p| exists(p)).collect()
}

fn remove_extra_files(root: &Path) -> bool {
    let paths = extra_paths(root, Path::is_file);
    for path in &paths {
        drop(std::fs::remove_file(path));
    }
    !paths.is_empty()
}

fn write_extra(root: &Path, certs: &[String]) -> std::io::Result<Vec<PathBuf>> {
    let paths: Vec<PathBuf> = (0..certs.len()).map(|i| extra_path(root, i)).collect();
    let dir = paths.first().and_then(|p| p.parent());
    dir.map_or(Ok(()), std::fs::create_dir_all)?;
    for (path, cert) in paths.iter().zip(certs) {
        std::fs::write(path, cert)?;
    }
    Ok(paths)
}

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
