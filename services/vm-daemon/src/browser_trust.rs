use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::desktop::{MAX_AGENT_UID, MIN_AGENT_UID};
use crate::error::DesktopError;
use crate::host::{Cmd, Host, HostError, Limited, Limits};
use crate::trust::{self, under};

pub const NSS_NICKNAME: &str = "magnet-vm-ca";
pub const POLICY_FILE: &str = "/etc/chromium/policies/managed/magnet-ca.json";
pub const EXTRA_POLICY_FILE: &str = "/etc/chromium/policies/managed/magnet-extra-ca.json";
const EXTRA_NICKNAME_PREFIX: &str = "magnet-extra-ca-";
const POLICY_KEY: &str = "CACertificates";
const POLICY_MODE: u32 = 0o644;
const NSS_PARENT: &str = ".pki";
const NSS_DIR: &str = ".pki/nssdb";
const NSS_CERT_DB: &str = "cert9.db";
const NSS_DIR_MODE: &str = "0700";
const CERTUTIL: &str = "/usr/bin/certutil";
const INSTALL: &str = "/usr/bin/install";
const SYSTEMD_RUN: &str = "systemd-run";
const STEP_RUNTIME_MAX_S: u64 = 10;
const STEP_TIMEOUT: Duration = Duration::from_secs(15);
const STEP_MEMORY_MAX: &str = "256M";
const STEP_TASKS_MAX: u32 = 16;
const STEP_OUTPUT_MAX_BYTES: usize = 4_096;
const GETENT_TIMEOUT: Duration = Duration::from_secs(10);
const PASSWD_MAX_BYTES: usize = 1024 * 1024;
const GETENT_LIMITS: Limits = Limits {
    timeout: GETENT_TIMEOUT,
    max_stdout: PASSWD_MAX_BYTES,
    max_stderr: STEP_OUTPUT_MAX_BYTES,
};
const STEP_LIMITS: Limits = Limits {
    timeout: STEP_TIMEOUT,
    max_stdout: STEP_OUTPUT_MAX_BYTES,
    max_stderr: STEP_OUTPUT_MAX_BYTES,
};
const TLS_ROOT_TRUST: &str = "C,,";
const UID_FIELD: usize = 2;
const HOME_FIELD: usize = 5;
const PEM_ARMOUR: &str = "-----";

pub async fn install(host: &dyn Host, root: &Path) {
    let ca = under(root, trust::INSTALLED_CA);
    if let Err(e) = write_policy(root, POLICY_FILE, std::slice::from_ref(&ca)) {
        tracing::error!(error = %e, "cannot write the Chromium VM CA policy");
    }
    for (user, home) in agent_users(host, root).await {
        if let Err(e) = add(host, &user, &home, &ca, NSS_NICKNAME).await {
            tracing::error!(user, error = %e, "VM CA not added to the user's NSS database");
        }
    }
}

pub async fn retract(host: &dyn Host, root: &Path) {
    remove_policy(root, POLICY_FILE);
    for (user, home) in agent_users(host, root).await {
        if let Err(e) = remove(host, &user, &home).await {
            tracing::error!(user, error = %e, "VM CA not removed from the user's NSS database");
        }
    }
}

pub async fn install_extra(host: &dyn Host, root: &Path, cas: &[PathBuf]) {
    let vm_ca = under(root, trust::INSTALLED_CA);
    let listed = vm_ca.is_file().then_some(vm_ca).into_iter();
    let listed: Vec<PathBuf> = listed.chain(cas.iter().cloned()).collect();
    if let Err(e) = write_policy(root, EXTRA_POLICY_FILE, &listed) {
        tracing::error!(error = %e, "cannot write the Chromium extra CA policy");
    }
    for (user, home) in agent_users(host, root).await {
        if let Err(e) = add_extra(host, &user, &home, cas).await {
            tracing::error!(user, error = %e, "extra CAs not added to the user's NSS database");
        }
    }
}

pub async fn retract_extra(host: &dyn Host, root: &Path) {
    remove_policy(root, EXTRA_POLICY_FILE);
    for (user, home) in agent_users(host, root).await {
        if let Err(e) = remove_extra(host, &user, &home).await {
            tracing::error!(user, error = %e, "extra CAs not removed from the user's NSS database");
        }
    }
}

pub async fn install_user(host: &dyn Host, root: &Path, user: &str, home: &str) {
    let ca = under(root, trust::INSTALLED_CA);
    let home = under(root, home);
    if host.exists(&ca.display().to_string()) {
        if let Err(e) = add(host, user, &home, &ca, NSS_NICKNAME).await {
            tracing::error!(user, error = %e, "VM CA not added to the new user's NSS database");
        }
    }
    let extras = trust::extra_paths(root, |p| host.exists(&p.display().to_string()));
    if extras.is_empty() {
        return;
    }
    if let Err(e) = add_extra(host, user, &home, &extras).await {
        tracing::error!(user, error = %e, "extra CAs not added to the new user's NSS database");
    }
}

fn remove_policy(root: &Path, file: &str) {
    match std::fs::remove_file(under(root, file)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            tracing::error!(file, error = %e, "cannot remove the Chromium VM CA policy");
        }
        _ => {}
    }
}

fn write_policy(root: &Path, file: &str, cas: &[PathBuf]) -> std::io::Result<()> {
    let mut ders = Vec::new();
    for ca in cas {
        let pem = std::fs::read_to_string(ca)?;
        let der: String = pem.lines().filter(|l| !l.starts_with(PEM_ARMOUR)).collect();
        ders.push(der);
    }
    let policy = serde_json::Map::from_iter([(POLICY_KEY.to_string(), serde_json::json!(ders))]);
    let path = under(root, file);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(&path, serde_json::Value::Object(policy).to_string())?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(POLICY_MODE))
}

async fn agent_users(host: &dyn Host, root: &Path) -> Vec<(String, PathBuf)> {
    let Some(passwd) = passwd(host).await else {
        return Vec::new();
    };
    let entries: Vec<_> = passwd.lines().filter_map(agent_entry).collect();
    entries
        .into_iter()
        .map(|(u, h)| (u, under(root, &h)))
        .collect()
}

async fn passwd(host: &dyn Host) -> Option<String> {
    let getent = Cmd::new("getent", ["passwd"]);
    match host.run_limited(&getent, &GETENT_LIMITS).await {
        Ok(out) if out.status == Some(0) && !out.stdout_truncated => {
            Some(String::from_utf8_lossy(&out.stdout).into_owned())
        }
        Ok(out) => {
            let (status, timed_out) = (out.status, out.timed_out);
            tracing::error!(
                ?status,
                timed_out,
                "getent passwd failed: browser trust skipped"
            );
            None
        }
        Err(e) => {
            tracing::error!(error = %e, "getent passwd failed: browser trust skipped");
            None
        }
    }
}

fn agent_entry(line: &str) -> Option<(String, String)> {
    let fields: Vec<&str> = line.split(':').collect();
    let uid: u32 = fields.get(UID_FIELD)?.parse().ok()?;
    let home = fields.get(HOME_FIELD).filter(|h| h.starts_with('/'))?;
    let agent = (MIN_AGENT_UID..=MAX_AGENT_UID).contains(&uid) && !fields[0].is_empty();
    agent.then(|| (fields[0].to_string(), (*home).to_string()))
}

async fn add(
    host: &dyn Host,
    user: &str,
    home: &Path,
    ca: &Path,
    nickname: &str,
) -> Result<(), DesktopError> {
    let Some(db) = nss_db(host, user, home) else {
        return Ok(());
    };
    let sql = ensure_db(host, user, home, &db).await?;
    delete_if_present(host, user, home, &sql, nickname).await?;
    let ca = ca.display().to_string();
    let trust = ["-A", "-n", nickname, "-t", TLS_ROOT_TRUST, "-i", &ca];
    let args = [&[CERTUTIL, "-d", &sql][..], &trust].concat();
    step_ok(host, user, home, &args).await
}

async fn ensure_db(
    host: &dyn Host,
    user: &str,
    home: &Path,
    db: &str,
) -> Result<String, DesktopError> {
    let parent = home.join(NSS_PARENT).display().to_string();
    let mkdir = [INSTALL, "-d", "-m", NSS_DIR_MODE, &parent, db];
    step_ok(host, user, home, &mkdir).await?;
    let sql = format!("sql:{db}");
    if !host.exists(&format!("{db}/{NSS_CERT_DB}")) {
        let create = [CERTUTIL, "-d", &sql, "-N", "--empty-password"];
        step_ok(host, user, home, &create).await?;
    }
    Ok(sql)
}

async fn add_extra(
    host: &dyn Host,
    user: &str,
    home: &Path,
    cas: &[PathBuf],
) -> Result<(), DesktopError> {
    remove_extra(host, user, home).await?;
    for (i, ca) in cas.iter().enumerate() {
        add(host, user, home, ca, &extra_nickname(i)).await?;
    }
    Ok(())
}

fn extra_nickname(index: usize) -> String {
    format!("{EXTRA_NICKNAME_PREFIX}{index}")
}

async fn remove_extra(host: &dyn Host, user: &str, home: &Path) -> Result<(), DesktopError> {
    let Some(db) = nss_db(host, user, home) else {
        return Ok(());
    };
    if !host.exists(&format!("{db}/{NSS_CERT_DB}")) {
        return Ok(());
    }
    for i in 0..trust::MAX_EXTRA_CAS {
        if !delete_if_present(host, user, home, &format!("sql:{db}"), &extra_nickname(i)).await? {
            break;
        }
    }
    Ok(())
}

async fn remove(host: &dyn Host, user: &str, home: &Path) -> Result<(), DesktopError> {
    let Some(db) = nss_db(host, user, home) else {
        return Ok(());
    };
    if !host.exists(&format!("{db}/{NSS_CERT_DB}")) {
        return Ok(());
    }
    let sql = format!("sql:{db}");
    delete_if_present(host, user, home, &sql, NSS_NICKNAME)
        .await
        .map(drop)
}

fn nss_db(host: &dyn Host, user: &str, home: &Path) -> Option<String> {
    if !host.exists(&home.display().to_string()) {
        tracing::warn!(user, "home missing: browser trust of the VM CA skipped");
        return None;
    }
    Some(home.join(NSS_DIR).display().to_string())
}

async fn delete_if_present(
    host: &dyn Host,
    user: &str,
    home: &Path,
    sql: &str,
    nickname: &str,
) -> Result<bool, DesktopError> {
    let list = [CERTUTIL, "-d", sql, "-L", "-n", nickname];
    if step(host, user, home, &list).await?.status != Some(0) {
        return Ok(false);
    }
    let delete = [CERTUTIL, "-d", sql, "-D", "-n", nickname];
    step_ok(host, user, home, &delete).await.map(|()| true)
}

async fn step_ok(
    host: &dyn Host,
    user: &str,
    home: &Path,
    args: &[&str],
) -> Result<(), DesktopError> {
    let out = step(host, user, home, args).await?;
    if out.status == Some(0) {
        return Ok(());
    }
    let cmd = args.join(" ");
    let status = out.status.unwrap_or(-1);
    let stderr = String::from_utf8_lossy(&out.stderr);
    let stderr = stderr.trim();
    Err(DesktopError::Host(HostError(format!(
        "`{cmd}` exited with {status}: {stderr}"
    ))))
}

async fn step(
    host: &dyn Host,
    user: &str,
    home: &Path,
    args: &[&str],
) -> Result<Limited, DesktopError> {
    let out = host
        .run_limited(&in_unit(user, home, args), &STEP_LIMITS)
        .await?;
    if out.timed_out {
        let cmd = args.join(" ");
        return Err(DesktopError::Host(HostError(format!("`{cmd}` timed out"))));
    }
    Ok(out)
}

fn in_unit(user: &str, home: &Path, args: &[&str]) -> Cmd {
    let mut unit_args: Vec<String> = vec![format!("--uid={user}"), format!("--gid={user}")];
    unit_args.extend(["--collect", "--quiet", "--wait", "--pipe"].map(String::from));
    let props = unit_props(home).into_iter();
    unit_args.extend(props.flat_map(|p| ["--property".to_string(), p]));
    unit_args.push("--".into());
    unit_args.extend(args.iter().map(|a| (*a).to_string()));
    Cmd::new(SYSTEMD_RUN, unit_args)
}

fn unit_props(home: &Path) -> [String; 14] {
    let home = home.display();
    [
        "NoNewPrivileges=yes".to_string(),
        "ProtectSystem=strict".to_string(),
        "ProtectHome=tmpfs".to_string(),
        format!("BindPaths={home}"),
        format!("ReadWritePaths={home}"),
        "PrivateTmp=yes".to_string(),
        "PrivateDevices=yes".to_string(),
        "PrivateNetwork=yes".to_string(),
        "RestrictAddressFamilies=AF_UNIX".to_string(),
        "RestrictSUIDSGID=yes".to_string(),
        "UMask=0077".to_string(),
        format!("MemoryMax={STEP_MEMORY_MAX}"),
        format!("TasksMax={STEP_TASKS_MAX}"),
        format!("RuntimeMaxSec={STEP_RUNTIME_MAX_S}"),
    ]
}

#[cfg(test)]
#[path = "browser_trust_tests.rs"]
mod tests;
