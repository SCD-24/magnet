//! Browser trust of the VM CA. Chromium (and other NSS clients, Electron apps included) ignore
//! the system bundle for added roots: they read the user's NSS database (`$HOME/.pki/nssdb`) and
//! Chromium's enterprise policy. So while the CA is installed ([`trust::INSTALLED_CA`]), each
//! agent user's database holds it as a trusted TLS root under [`NSS_NICKNAME`], and
//! [`POLICY_FILE`] carries it as Chromium's `CACertificates` policy; once it is retracted both
//! are removed.
//!
//! Every per-user step runs as that user in its own sandboxed, time-bounded transient unit
//! ([`in_unit`]), never as a bare child of the daemon: the database directory is the agent's, and
//! what NSS loads from it must run under the same confinement as the agent's own code. So nothing
//! in a home the agent controls is written by root. A home that does not exist is skipped, never
//! created. Failures and timeouts are logged and never stop the daemon or the other users.
//! Certificate bytes are never logged.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::desktop::{MAX_AGENT_UID, MIN_AGENT_UID};
use crate::error::DesktopError;
use crate::host::{Cmd, Host, HostError, Limited, Limits};
use crate::trust::{self, under};

/// Nickname of the VM CA in each agent user's NSS database.
pub const NSS_NICKNAME: &str = "magnet-vm-ca";
/// Chromium's managed policy file carrying the VM CA (Debian's `chromium` reads this directory).
pub const POLICY_FILE: &str = "/etc/chromium/policies/managed/magnet-ca.json";
/// The Chromium policy listing extra trusted roots, each as base64 DER.
const POLICY_KEY: &str = "CACertificates";
/// Mode of [`POLICY_FILE`]: root writes, everyone reads.
const POLICY_MODE: u32 = 0o644;
/// The NSS database's parent, relative to a home.
const NSS_PARENT: &str = ".pki";
/// The NSS database, relative to a home: where NSS clients look, whatever their profile dir.
const NSS_DIR: &str = ".pki/nssdb";
/// The file of an `sql:` NSS database holding certificates; its presence means the db exists.
const NSS_CERT_DB: &str = "cert9.db";
/// Mode of the NSS database directories.
const NSS_DIR_MODE: &str = "0700";
/// Manages NSS databases (package `libnss3-tools`).
const CERTUTIL: &str = "/usr/bin/certutil";
/// Creates directories with a mode (coreutils).
const INSTALL: &str = "/usr/bin/install";
/// Runs a command in a transient systemd unit.
const SYSTEMD_RUN: &str = "systemd-run";
/// `RuntimeMaxSec` of a per-user step's unit: systemd stops it after this many seconds.
const STEP_RUNTIME_MAX_S: u64 = 10;
/// How long the daemon waits for a per-user step: past the unit's own limit, as a backstop.
const STEP_TIMEOUT: Duration = Duration::from_secs(15);
/// `MemoryMax` of a per-user step's unit.
const STEP_MEMORY_MAX: &str = "256M";
/// `TasksMax` of a per-user step's unit.
const STEP_TASKS_MAX: u32 = 16;
/// Bytes of a per-user step's stdout kept (unused) and of any command's stderr kept (a failed
/// step's stderr is part of its error).
const STEP_OUTPUT_MAX_BYTES: usize = 4_096;
/// How long `getent passwd` may run.
const GETENT_TIMEOUT: Duration = Duration::from_secs(10);
/// Largest `passwd` listing read; a longer one is not parsed (its last line could be cut).
const PASSWD_MAX_BYTES: usize = 1024 * 1024;
/// Bounds of `getent passwd`.
const GETENT_LIMITS: Limits = Limits {
    timeout: GETENT_TIMEOUT,
    max_stdout: PASSWD_MAX_BYTES,
    max_stderr: STEP_OUTPUT_MAX_BYTES,
};
/// Bounds of the daemon's wait for one per-user step.
const STEP_LIMITS: Limits = Limits {
    timeout: STEP_TIMEOUT,
    max_stdout: STEP_OUTPUT_MAX_BYTES,
    max_stderr: STEP_OUTPUT_MAX_BYTES,
};
/// `certutil` trust flags: a trusted CA for TLS servers, nothing for mail or code signing.
const TLS_ROOT_TRUST: &str = "C,,";
/// `passwd` fields: name, password, uid, gid, gecos, home, shell.
const UID_FIELD: usize = 2;
const HOME_FIELD: usize = 5;
/// Marks the PEM armour lines around the base64 DER body.
const PEM_ARMOUR: &str = "-----";

/// The CA is installed below `root` (`/` in the daemon): writes [`POLICY_FILE`] and adds the CA
/// to every existing agent user's NSS database. Never fails; failures are logged.
pub async fn install(host: &dyn Host, root: &Path) {
    let ca = under(root, trust::INSTALLED_CA);
    if let Err(e) = write_policy(root, &ca) {
        tracing::error!(error = %e, "cannot write the Chromium VM CA policy");
    }
    for (user, home) in agent_users(host, root).await {
        if let Err(e) = add(host, &user, &home, &ca).await {
            tracing::error!(user, error = %e, "VM CA not added to the user's NSS database");
        }
    }
}

/// The CA was retracted: removes [`POLICY_FILE`] and the CA from every existing agent user's NSS
/// database. Never fails; failures are logged.
pub async fn retract(host: &dyn Host, root: &Path) {
    match std::fs::remove_file(under(root, POLICY_FILE)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            tracing::error!(error = %e, "cannot remove the Chromium VM CA policy");
        }
        _ => {}
    }
    for (user, home) in agent_users(host, root).await {
        if let Err(e) = remove(host, &user, &home).await {
            tracing::error!(user, error = %e, "VM CA not removed from the user's NSS database");
        }
    }
}

/// A newly created agent user with home `home`: adds the CA to its NSS database when the CA is
/// installed below `root`. Never fails; a failure is logged.
pub async fn install_user(host: &dyn Host, root: &Path, user: &str, home: &str) {
    let ca = under(root, trust::INSTALLED_CA);
    if !host.exists(&ca.display().to_string()) {
        return;
    }
    if let Err(e) = add(host, user, &under(root, home), &ca).await {
        tracing::error!(user, error = %e, "VM CA not added to the new user's NSS database");
    }
}

/// Writes [`POLICY_FILE`] below `root` with the base64 DER body of the PEM certificate `ca`.
fn write_policy(root: &Path, ca: &Path) -> std::io::Result<()> {
    let pem = std::fs::read_to_string(ca)?;
    let der: String = pem.lines().filter(|l| !l.starts_with(PEM_ARMOUR)).collect();
    let policy = serde_json::Map::from_iter([(POLICY_KEY.to_string(), serde_json::json!([der]))]);
    let path = under(root, POLICY_FILE);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(&path, serde_json::Value::Object(policy).to_string())?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(POLICY_MODE))
}

/// Every agent user (uid in the agent range) and its home below `root`, from `getent passwd`;
/// empty (logged) when `passwd` cannot be listed in time and in full.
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

/// The full output of `getent passwd`, or `None` (logged) when it fails, times out or is cut.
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

/// The name and home of a `passwd` line whose uid is in the agent range.
fn agent_entry(line: &str) -> Option<(String, String)> {
    let fields: Vec<&str> = line.split(':').collect();
    let uid: u32 = fields.get(UID_FIELD)?.parse().ok()?;
    let home = fields.get(HOME_FIELD).filter(|h| h.starts_with('/'))?;
    let agent = (MIN_AGENT_UID..=MAX_AGENT_UID).contains(&uid) && !fields[0].is_empty();
    agent.then(|| (fields[0].to_string(), (*home).to_string()))
}

/// Makes `user`'s NSS database exist and hold `ca` as a trusted TLS root under [`NSS_NICKNAME`],
/// replacing an earlier entry (so a changed CA replaces the old one and nothing duplicates). A
/// missing home is skipped.
async fn add(host: &dyn Host, user: &str, home: &Path, ca: &Path) -> Result<(), DesktopError> {
    let Some(db) = nss_db(host, user, home) else {
        return Ok(());
    };
    let sql = ensure_db(host, user, home, &db).await?;
    delete_if_present(host, user, home, &sql).await?;
    let ca = ca.display().to_string();
    let trust = ["-A", "-n", NSS_NICKNAME, "-t", TLS_ROOT_TRUST, "-i", &ca];
    let args = [&[CERTUTIL, "-d", &sql][..], &trust].concat();
    step_ok(host, user, home, &args).await
}

/// Creates `user`'s database directory `db` (in `home`) and, when missing, the database itself;
/// returns the database's `sql:` name.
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

/// Removes [`NSS_NICKNAME`] from `user`'s NSS database, if the home and the database exist.
async fn remove(host: &dyn Host, user: &str, home: &Path) -> Result<(), DesktopError> {
    let Some(db) = nss_db(host, user, home) else {
        return Ok(());
    };
    if !host.exists(&format!("{db}/{NSS_CERT_DB}")) {
        return Ok(());
    }
    delete_if_present(host, user, home, &format!("sql:{db}")).await
}

/// `user`'s NSS database path, or `None` (logged) when its home does not exist.
fn nss_db(host: &dyn Host, user: &str, home: &Path) -> Option<String> {
    if !host.exists(&home.display().to_string()) {
        tracing::warn!(user, "home missing: browser trust of the VM CA skipped");
        return None;
    }
    Some(home.join(NSS_DIR).display().to_string())
}

/// Deletes [`NSS_NICKNAME`] from `user`'s database `sql` (in `home`) when it holds it.
async fn delete_if_present(
    host: &dyn Host,
    user: &str,
    home: &Path,
    sql: &str,
) -> Result<(), DesktopError> {
    let list = [CERTUTIL, "-d", sql, "-L", "-n", NSS_NICKNAME];
    if step(host, user, home, &list).await?.status != Some(0) {
        return Ok(());
    }
    let delete = [CERTUTIL, "-d", sql, "-D", "-n", NSS_NICKNAME];
    step_ok(host, user, home, &delete).await
}

/// Runs `args` as `user` in a unit ([`in_unit`]) and fails unless it exits 0. The error names the
/// command, its exit status and the trimmed stderr of the step, bounded by [`STEP_LIMITS`].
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

/// Runs `args` as `user` in a unit ([`in_unit`]), waiting at most [`STEP_TIMEOUT`]; returns what
/// it printed and how it exited (no status when killed by a signal). A timeout is an error.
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

/// `args` run as `user` in a transient unit with no network, no devices, a read-only system, only
/// `home` of the homes (writable), and bounded memory, tasks and run time. Not shared with the
/// desktop's sandbox (`DesktopManager::sandbox_props`), which is bound to a manager's config.
fn in_unit(user: &str, home: &Path, args: &[&str]) -> Cmd {
    let mut unit_args: Vec<String> = vec![format!("--uid={user}"), format!("--gid={user}")];
    unit_args.extend(["--collect", "--quiet", "--wait", "--pipe"].map(String::from));
    let props = unit_props(home).into_iter();
    unit_args.extend(props.flat_map(|p| ["--property".to_string(), p]));
    unit_args.push("--".into());
    unit_args.extend(args.iter().map(|a| (*a).to_string()));
    Cmd::new(SYSTEMD_RUN, unit_args)
}

/// The sandbox and limits of a per-user step's unit, whose only writable home is `home`.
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
