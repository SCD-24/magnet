//! Tests of `browser_trust.rs`: the VM CA reaches each agent user's NSS database and Chromium's
//! managed policy, below a temp root through a fake host.

use std::path::Path;
use std::time::Duration;

use crate::host::{FakeHost, LimitedReply, Limits};
use crate::trust::{install, install_extra, EXTRA_SOURCE_CA, SOURCE_CA};

const CERT: &str = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ0FfVEVTVA==\nabc+/def=\n-----END CERTIFICATE-----\n";
const USER_A: &str = "agent-01arz3ndektsv4rrffq69g5faw";
const POLICY: &str = "etc/chromium/policies/managed/magnet-ca.json";

fn stage(root: &Path, content: &str) {
    let source = root.join(SOURCE_CA.trim_start_matches('/'));
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(source, content).unwrap();
}

/// `user`'s `passwd` line, as `getent passwd` prints it.
fn passwd(user: &str, uid: u32) -> String {
    format!("{user}:x:{uid}:{uid}::/home/{user}:/usr/sbin/nologin\n")
}

/// A host listing `entries` in `passwd`, on which the homes of `existing` exist below `root`.
fn host_with(root: &Path, entries: &str, existing: &[&str]) -> FakeHost {
    let host = FakeHost::new();
    let stdout = entries.as_bytes().to_vec();
    host.reply_limited(
        "getent passwd",
        LimitedReply {
            stdout,
            ..LimitedReply::default()
        },
    );
    for user in existing {
        host.add_path(&format!("{}/home/{user}", root.display()));
    }
    host
}

/// The sandboxed, time-bounded unit that runs `cmd` as `user` on its home below `root`.
fn in_unit(root: &Path, user: &str, cmd: &str) -> String {
    let home = format!("{}/home/{user}", root.display());
    format!(
        "systemd-run --uid={user} --gid={user} --collect --quiet --wait --pipe \
         --property NoNewPrivileges=yes --property ProtectSystem=strict \
         --property ProtectHome=tmpfs --property BindPaths={home} \
         --property ReadWritePaths={home} --property PrivateTmp=yes \
         --property PrivateDevices=yes --property PrivateNetwork=yes \
         --property RestrictAddressFamilies=AF_UNIX --property RestrictSUIDSGID=yes \
         --property UMask=0077 --property MemoryMax=256M --property TasksMax=16 \
         --property RuntimeMaxSec=10 -- {cmd}"
    )
}

/// The unit line that runs `certutil <args>` on `user`'s database below `root`.
fn certutil(root: &Path, user: &str, args: &str) -> String {
    let db = format!("{}/home/{user}/.pki/nssdb", root.display());
    in_unit(root, user, &format!("/usr/bin/certutil -d sql:{db} {args}"))
}

#[tokio::test]
async fn an_installed_ca_reaches_an_existing_agent_s_nss_db_in_a_sandboxed_unit_and_the_policy() {
    let root = tempfile::tempdir().unwrap();
    stage(root.path(), CERT);
    let host = host_with(root.path(), &passwd(USER_A, 20_001), &[USER_A]);
    assert!(install(&host, root.path()).await);
    let ca = format!(
        "{}/usr/local/share/ca-certificates/magnet-vm-ca.crt",
        root.path().display()
    );
    let add = certutil(
        root.path(),
        USER_A,
        &format!("-A -n magnet-vm-ca -t C,, -i {ca}"),
    );
    let lines = host.lines();
    assert!(lines.contains(&add), "{lines:?}");
    let bare = |l: &&String| !l.starts_with("systemd-run ") && l.contains("certutil");
    assert!(!lines.iter().any(|l| l.starts_with("runuser")), "{lines:?}");
    assert!(!lines.iter().any(|l| bare(&l)), "{lines:?}");
    let policy = std::fs::read_to_string(root.path().join(POLICY)).unwrap();
    let policy: serde_json::Value = serde_json::from_str(&policy).unwrap();
    assert_eq!(
        policy,
        serde_json::json!({"CACertificates": ["MIIBszCCAVmgAwIBAgIUQ0FfVEVTVA==abc+/def="]})
    );
}

const CERT_2: &str =
    "-----BEGIN CERTIFICATE-----\nMIIBtDCCAVqgAwIBAgIUTkVXX0NB\n-----END CERTIFICATE-----\n";
const USER_B: &str = "agent-01arz3ndektsv4rrffq69g5fax";

fn adds(host: &FakeHost) -> Vec<String> {
    let mut lines = host.lines();
    lines.retain(|l| l.contains(" -A -n magnet-vm-ca "));
    lines
}

#[tokio::test]
async fn a_step_unit_allows_only_unix_sockets_as_address_families() {
    let root = tempfile::tempdir().unwrap();
    stage(root.path(), CERT);
    let host = host_with(root.path(), &passwd(USER_A, 20_001), &[USER_A]);
    assert!(install(&host, root.path()).await);
    let lines = host.lines();
    let unit = lines
        .iter()
        .find(|l| l.starts_with("systemd-run "))
        .expect("a step");
    assert!(
        unit.contains("--property RestrictAddressFamilies=AF_UNIX"),
        "{unit}"
    );
    assert!(!unit.contains("RestrictAddressFamilies=none"), "{unit}");
}

#[tokio::test]
async fn a_failed_step_error_names_its_status_and_stderr() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home").join(USER_A);
    let host = FakeHost::new();
    let fails = LimitedReply {
        status: 1,
        stderr: b"certutil: no such database\n".to_vec(),
        ..LimitedReply::default()
    };
    host.reply_limited(&format!("systemd-run --uid={USER_A} "), fails);
    let args = ["/usr/bin/certutil", "-L", "-n", "magnet-vm-ca"];
    let err = super::step_ok(&host, USER_A, &home, &args)
        .await
        .unwrap_err();
    let text = err.to_string();
    assert!(
        text.contains("`/usr/bin/certutil -L -n magnet-vm-ca` exited with 1"),
        "{text}"
    );
    assert!(text.ends_with("certutil: no such database"), "{text}");
}

#[tokio::test]
async fn a_new_db_is_created_once_and_a_changed_ca_replaces_the_old_entry() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home").join(USER_A);
    stage(root.path(), CERT);
    let host = host_with(root.path(), &passwd(USER_A, 20_001), &[USER_A]);
    assert!(install(&host, root.path()).await);
    let lines = host.lines();
    let mkdir = format!(
        "/usr/bin/install -d -m 0700 {} {}",
        home.join(".pki").display(),
        home.join(".pki/nssdb").display()
    );
    assert_eq!(
        lines[2..5],
        [
            in_unit(root.path(), USER_A, &mkdir),
            certutil(root.path(), USER_A, "-N --empty-password"),
            certutil(root.path(), USER_A, "-L -n magnet-vm-ca"),
        ]
    );
    // Second boot, CA changed: the db exists, the old entry is deleted, then the new one added.
    stage(root.path(), CERT_2);
    let host = host_with(root.path(), &passwd(USER_A, 20_001), &[USER_A]);
    host.add_path(&home.join(".pki/nssdb/cert9.db").display().to_string());
    assert!(install(&host, root.path()).await);
    let lines = host.lines();
    assert!(!lines.iter().any(|l| l.contains(" -N ")), "{lines:?}");
    let delete = certutil(root.path(), USER_A, "-D -n magnet-vm-ca");
    let at = lines.iter().position(|l| *l == delete).expect("delete");
    assert_eq!(lines[at + 1], adds(&host)[0]);
    assert_eq!(adds(&host).len(), 1);
    let policy = std::fs::read_to_string(root.path().join(POLICY)).unwrap();
    assert!(policy.contains("MIIBtDCCAVqgAwIBAgIUTkVXX0NB") && !policy.contains("abc+/def="));
}

#[tokio::test]
async fn retraction_removes_the_nickname_and_the_policy() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home").join(USER_A);
    stage(root.path(), CERT);
    assert!(install(&FakeHost::new(), root.path()).await);
    assert!(root.path().join(POLICY).exists());
    std::fs::remove_file(root.path().join(SOURCE_CA.trim_start_matches('/'))).unwrap();
    let host = host_with(root.path(), &passwd(USER_A, 20_001), &[USER_A]);
    host.add_path(&home.join(".pki/nssdb/cert9.db").display().to_string());
    assert!(!install(&host, root.path()).await);
    assert!(!root.path().join(POLICY).exists());
    assert_eq!(
        host.lines()[2..],
        [
            certutil(root.path(), USER_A, "-L -n magnet-vm-ca"),
            certutil(root.path(), USER_A, "-D -n magnet-vm-ca"),
        ]
    );
}

#[tokio::test]
async fn a_hanging_or_failing_user_does_not_stop_the_next_and_every_command_is_bounded() {
    let hangs = LimitedReply {
        hangs: true,
        ..LimitedReply::default()
    };
    let fails = LimitedReply {
        status: 1,
        ..LimitedReply::default()
    };
    for reply in [hangs, fails] {
        let root = tempfile::tempdir().unwrap();
        stage(root.path(), CERT);
        let entries = [
            "root:x:0:0:root:/root:/bin/bash\n".to_string(),
            "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n".to_string(),
            passwd(USER_A, 20_001),
            passwd("agent-gone", 20_003),
            passwd(USER_B, 20_002),
        ]
        .concat();
        let host = host_with(root.path(), &entries, &[USER_A, USER_B]);
        host.add_path(&format!("{}/root", root.path().display()));
        host.reply_limited(&format!("systemd-run --uid={USER_A} "), reply);
        assert!(install(&host, root.path()).await);
        let lines = host.lines();
        let users: Vec<&str> = lines[2..]
            .iter()
            .map(|l| l.strip_prefix("systemd-run --uid=").unwrap())
            .map(|l| l.split(' ').next().unwrap())
            .collect();
        assert_eq!(users[0], USER_A, "{lines:?}");
        assert!(
            users.iter().all(|u| *u == USER_A || *u == USER_B),
            "{users:?}"
        );
        let ca = root
            .path()
            .join("usr/local/share/ca-certificates/magnet-vm-ca.crt");
        let add_b = format!("-A -n magnet-vm-ca -t C,, -i {}", ca.display());
        assert_eq!(adds(&host), [certutil(root.path(), USER_B, &add_b)]);
        assert!(root.path().join(POLICY).exists());
        let limits = host.limits();
        assert_eq!(limits[0].timeout, Duration::from_secs(10), "getent passwd");
        let step = Limits {
            timeout: Duration::from_secs(15),
            max_stdout: 4_096,
            max_stderr: 4_096,
        };
        assert!(limits[1..].iter().all(|l| *l == step), "{limits:?}");
        assert_eq!(
            limits.len(),
            lines.len() - 1,
            "every command but update-ca-certificates"
        );
    }
}

const CERT_3: &str =
    "-----BEGIN CERTIFICATE-----\nMIIBuDCCAVagAwIBAgIUQ0VSVF8z\n-----END CERTIFICATE-----\n";
const EXTRA_POLICY: &str = "etc/chromium/policies/managed/magnet-extra-ca.json";

fn stage_extra(root: &Path, content: &str) {
    let source = root.join(EXTRA_SOURCE_CA.trim_start_matches('/'));
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(source, content).unwrap();
}

/// A host as [`host_with`] for [`USER_A`], whose NSS db exists and holds the first `held` extra
/// CAs (a lookup of any other extra nickname fails).
fn host_with_extras(root: &Path, held: usize) -> FakeHost {
    let host = host_with(root, &passwd(USER_A, 20_001), &[USER_A]);
    host.add_path(&format!(
        "{}/home/{USER_A}/.pki/nssdb/cert9.db",
        root.display()
    ));
    let absent = LimitedReply {
        status: 1,
        ..LimitedReply::default()
    };
    host.reply_limited(&certutil(root, USER_A, "-L -n magnet-extra-ca-"), absent);
    for i in 0..held {
        let list = certutil(root, USER_A, &format!("-L -n magnet-extra-ca-{i}"));
        host.reply_limited(&list, LimitedReply::default());
    }
    host
}

fn policy(root: &Path, file: &str) -> serde_json::Value {
    serde_json::from_str(&std::fs::read_to_string(root.join(file)).unwrap()).unwrap()
}

#[tokio::test]
async fn extra_cas_reach_the_nss_db_and_the_policy_next_to_the_vm_ca() {
    let root = tempfile::tempdir().unwrap();
    stage(root.path(), CERT);
    stage_extra(root.path(), &format!("{CERT_2}{CERT_3}"));
    let host = host_with_extras(root.path(), 0);
    assert!(install(&host, root.path()).await);
    assert_eq!(install_extra(&host, root.path()).await, 2);
    let lines = host.lines();
    let dir = root.path().join("usr/local/share/ca-certificates");
    let vm_add = format!(
        "-A -n magnet-vm-ca -t C,, -i {}",
        dir.join("magnet-vm-ca.crt").display()
    );
    assert!(
        lines.contains(&certutil(root.path(), USER_A, &vm_add)),
        "{lines:?}"
    );
    for (i, _) in [CERT_2, CERT_3].iter().enumerate() {
        let file = dir.join(format!("magnet-extra-ca-{i}.crt"));
        let add = format!("-A -n magnet-extra-ca-{i} -t C,, -i {}", file.display());
        assert!(
            lines.contains(&certutil(root.path(), USER_A, &add)),
            "{lines:?}"
        );
    }
    assert!(
        !lines.iter().any(|l| l.contains(" -D -n magnet-extra-ca-")),
        "{lines:?}"
    );
    let vm_der = "MIIBszCCAVmgAwIBAgIUQ0FfVEVTVA==abc+/def=";
    let extra_ders = [
        "MIIBtDCCAVqgAwIBAgIUTkVXX0NB",
        "MIIBuDCCAVagAwIBAgIUQ0VSVF8z",
    ];
    assert_eq!(
        policy(root.path(), POLICY),
        serde_json::json!({"CACertificates": [vm_der]})
    );
    let both = serde_json::json!({"CACertificates": [vm_der, extra_ders[0], extra_ders[1]]});
    assert_eq!(policy(root.path(), EXTRA_POLICY), both);
}

#[tokio::test]
async fn retracted_extra_cas_leave_the_vm_ca_in_the_nss_db_and_the_policy() {
    let root = tempfile::tempdir().unwrap();
    stage(root.path(), CERT);
    stage_extra(root.path(), &format!("{CERT_2}{CERT_3}"));
    assert!(install(&FakeHost::new(), root.path()).await);
    assert_eq!(install_extra(&FakeHost::new(), root.path()).await, 2);
    std::fs::remove_file(root.path().join(EXTRA_SOURCE_CA.trim_start_matches('/'))).unwrap();
    let host = host_with_extras(root.path(), 2);
    assert_eq!(install_extra(&host, root.path()).await, 0);
    let extra = |args: &str| certutil(root.path(), USER_A, args);
    assert_eq!(
        host.lines()[2..],
        [
            extra("-L -n magnet-extra-ca-0"),
            extra("-D -n magnet-extra-ca-0"),
            extra("-L -n magnet-extra-ca-1"),
            extra("-D -n magnet-extra-ca-1"),
            extra("-L -n magnet-extra-ca-2"),
        ]
    );
    assert!(!root.path().join(EXTRA_POLICY).exists());
    assert!(root.path().join(POLICY).exists());
}

#[tokio::test]
async fn a_new_agent_user_gets_the_installed_extra_cas() {
    let root = tempfile::tempdir().unwrap();
    let file = root
        .path()
        .join("usr/local/share/ca-certificates/magnet-extra-ca-0.crt");
    let host = FakeHost::new();
    host.add_path(&format!("{}/home/{USER_A}", root.path().display()));
    host.add_path(&file.display().to_string());
    crate::browser_trust::install_user(&host, root.path(), USER_A, &format!("/home/{USER_A}"))
        .await;
    let add = format!("-A -n magnet-extra-ca-0 -t C,, -i {}", file.display());
    let lines = host.lines();
    assert!(
        lines.contains(&certutil(root.path(), USER_A, &add)),
        "{lines:?}"
    );
}
