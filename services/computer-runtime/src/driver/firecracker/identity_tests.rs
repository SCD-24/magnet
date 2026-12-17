//! Tests of `identity.rs`: the minted leaf, the config drive's contents and expiry record, its
//! place among the drives, and restores of snapshots taken with and without it.

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;

use rcgen::{BasicConstraints, CertifiedIssuer, IsCa, PublicKeyData};
use vm_daemon::transport::{SyncSettings, Transport};
use x509_parser::extensions::GeneralName;
use x509_parser::pem::{parse_x509_pem, Pem};

use super::super::archive::{self, tests::env, tests::hibernated};
use super::super::config::tests::ca_with_registered_id_san;
use super::super::ops::tests::{image, stand_in_cfg};
use super::super::tests::{layout, running, serve_seen, spec, Seen, ID};
use super::super::ImageDriver;
use super::*;
use crate::driver::host_tools::LinuxHostTools;
use crate::driver::{ColdBootReason, Observe, Restored, VmDriver, VmmState};
use crate::machine::VmKind;

/// Writes a throwaway issuer CA (`issuer-ca.pem`, `issuer-ca.key`) and a trust bundle
/// (`bundle.pem`, the CA itself) into `dir`, and names them in `env`.
pub(crate) fn issuer_files(dir: &Path, env: &mut HashMap<&'static str, String>) {
    let key = KeyPair::generate().unwrap();
    let cert = ca_params("test issuer").self_signed(&key).unwrap();
    for (var, name, pem) in [
        ("VM_ISSUER_CA_CERT", "issuer-ca.pem", cert.pem()),
        ("VM_ISSUER_CA_KEY", "issuer-ca.key", key.serialize_pem()),
        ("COMPUTER_TLS_BUNDLE", "bundle.pem", cert.pem()),
    ] {
        let path = dir.join(name);
        std::fs::write(&path, pem).unwrap();
        env.insert(var, path.display().to_string());
    }
}

/// Parameters of an unconstrained CA named `cn`.
fn ca_params(cn: &str) -> CertificateParams {
    let mut params = CertificateParams::new(vec![]).unwrap();
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.distinguished_name.push(DnType::CommonName, cn);
    params
}

/// The output of `debugfs -R <request>` on the ext4 image `image`.
fn debugfs(image: &Path, request: &str) -> String {
    let out = std::process::Command::new("debugfs")
        .args(["-R", request])
        .arg(image)
        .output()
        .unwrap();
    assert!(out.status.success(), "debugfs {request}");
    String::from_utf8(out.stdout).unwrap()
}

/// The `PUT /drives/*` bodies the stand-in API received, in order.
fn drives(seen: &Seen) -> Vec<serde_json::Value> {
    let seen = seen.lock().unwrap();
    let puts = seen.iter().filter(|r| r.starts_with("PUT /drives/"));
    puts.map(|r| serde_json::from_str(&r[r.find('{').unwrap()..]).unwrap())
        .collect()
}

#[test]
fn a_minted_leaf_is_the_vm_for_thirty_days_with_a_new_key_each_time() {
    let dir = tempfile::tempdir().unwrap();
    let mut env = HashMap::new();
    issuer_files(dir.path(), &mut env);
    let read = |var: &str| std::fs::read_to_string(&env[var]).unwrap();
    let (ca_pem, ca_key) = (read("VM_ISSUER_CA_CERT"), read("VM_ISSUER_CA_KEY"));
    // 1_800_000_000 seconds after the epoch.
    let now = UNIX_EPOCH + Duration::from_hours(500_000);
    let id = mint(&ca_pem, &ca_key, ID, now + Duration::from_millis(250)).unwrap();
    let again = mint(&ca_pem, &ca_key, ID, now).unwrap();
    assert_ne!(id.key_pem, again.key_pem);

    let (_, ca) = parse_x509_pem(ca_pem.as_bytes()).unwrap();
    let ca = ca.parse_x509().unwrap();
    let (_, leaf) = parse_x509_pem(id.cert_pem.as_bytes()).unwrap();
    let leaf = leaf.parse_x509().unwrap();
    leaf.verify_signature(Some(ca.public_key())).unwrap();
    assert_eq!(leaf.issuer(), ca.subject());
    let key = KeyPair::from_pem(&id.key_pem).unwrap();
    assert_eq!(leaf.public_key().raw, key.subject_public_key_info());

    let san = leaf.subject_alternative_name().unwrap().unwrap().value;
    let mut names: Vec<String> = san
        .general_names
        .iter()
        .map(|n| match n {
            GeneralName::URI(u) => format!("URI:{u}"),
            GeneralName::DNSName(d) => format!("DNS:{d}"),
            other => format!("{other:?}"),
        })
        .collect();
    names.sort();
    let uri = format!("URI:spiffe://magnet.local/vm/{ID}");
    assert_eq!(names, ["DNS:vm-daemon".to_string(), uri]);
    let eku = leaf.extended_key_usage().unwrap().unwrap().value;
    assert!(eku.server_auth && eku.client_auth);
    let validity = leaf.validity();
    assert_eq!(validity.not_before.timestamp(), 1_800_000_000);
    let lifetime = validity.not_after.timestamp() - validity.not_before.timestamp();
    assert_eq!(lifetime, 30 * 24 * 60 * 60);
    let expiry = not_after(now + Duration::from_millis(250)).unwrap();
    let expiry = expiry.duration_since(UNIX_EPOCH).unwrap().as_secs();
    assert_eq!(
        i64::try_from(expiry).unwrap(),
        validity.not_after.timestamp()
    );
}

#[test]
fn mint_refuses_an_issuer_ca_rcgen_0_13_could_not_convert() {
    let (ca_pem, ca_key) = ca_with_registered_id_san();
    let err = mint(&ca_pem, &ca_key.serialize_pem(), ID, SystemTime::now())
        .err()
        .unwrap();
    assert!(err.to_string().contains("issuer CA certificate: "), "{err}");
}

#[tokio::test]
async fn the_config_drive_holds_the_identity_and_no_staging_is_left() {
    let env = env();
    let l = layout(&env);
    std::fs::create_dir_all(l.root()).unwrap();
    let mut keys = Vec::new();
    for _ in 0..2 {
        let mut guard = crate::driver::firecracker::launcher::test_guard(&l);
        write_config_drive(&LinuxHostTools, &env.cfg, &l, &spec(ID), &mut guard)
            .await
            .unwrap();
        guard.disarm();
        keys.push(debugfs(&l.config_drive(), "cat /tls.key"));
    }
    let drive = l.config_drive();
    let mode = std::fs::metadata(&drive).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
    assert!(!l.config_staging().exists());
    assert!(!drive.with_extension("ext4.tmp").exists());
    let stat = debugfs(&drive, "stat /tls.key");
    assert!(stat.contains("Mode:  0600"), "{stat}");
    assert_eq!(
        debugfs(&drive, "cat /vm-daemon.env"),
        "VM_DAEMON_TLS_CERT=/etc/magnet/tls.crt\n\
         VM_DAEMON_TLS_KEY=/etc/magnet/tls.key\n\
         VM_DAEMON_TLS_BUNDLE=/etc/magnet/bundle.pem\n\
         VM_DAEMON_USER_ID=user\n\
         VM_DAEMON_VM_ID=01J9ZK3Q4R5S6T7V8W9XYZABCD\n\
         VM_DAEMON_SHARED_DISK=/dev/vdd\n"
    );
    let bundle = std::fs::read_to_string(&env.cfg.issuer.bundle).unwrap();
    assert_eq!(debugfs(&drive, "cat /bundle.pem"), bundle);
    let cert = debugfs(&drive, "cat /tls.crt");
    let (_, cert) = parse_x509_pem(cert.as_bytes()).unwrap();
    let cert = cert.parse_x509().unwrap();
    let key = KeyPair::from_pem(&keys[1]).unwrap();
    assert_eq!(cert.public_key().raw, key.subject_public_key_info());
    assert_ne!(keys[0], keys[1], "each build mints a new key");
    let recorded = std::fs::read_to_string(l.identity_expiry()).unwrap();
    let not_after = cert.validity().not_after.timestamp();
    assert_eq!(
        recorded.trim(),
        not_after.to_string(),
        "the leaf's notAfter"
    );
}

/// An own-computer VM's env also names its agent (the sync's agent for pulls and unattributed
/// writes); an id that could add a line to the file is refused and nothing is written.
#[tokio::test]
async fn the_env_names_the_agent_of_an_own_computer_vm_and_refuses_a_bad_id() {
    let env = env();
    let l = layout(&env);
    std::fs::create_dir_all(l.root()).unwrap();
    let mut own = spec(ID);
    (own.kind, own.agent_id) = (VmKind::Isolated, Some("01J9ZK3Q4R5S6T7V8W9XYZAGNT".into()));
    let vars = daemon_env(&own).unwrap();
    assert!(
        vars.ends_with("VM_DAEMON_SYNC_AGENT_ID=01J9ZK3Q4R5S6T7V8W9XYZAGNT\n"),
        "{vars}"
    );

    own.user_id = "user\nVM_DAEMON_VM_ID=other".into();
    let mut guard = crate::driver::firecracker::launcher::test_guard(&l);
    let err = write_config_drive(&LinuxHostTools, &env.cfg, &l, &own, &mut guard)
        .await
        .unwrap_err();
    assert!(err.message().contains("user id"), "{err}");
    assert!(!l.config_drive().exists());
}

/// The env names the ids the guest's vm-daemon syncs as: a shared VM its user and VM, an
/// own-computer VM also its agent as the sync's default agent.
#[test]
fn vm_daemon_reads_the_sync_ids_from_the_env() {
    let shared = spec(ID);
    let mut own = spec(ID);
    (own.kind, own.agent_id) = (VmKind::Isolated, Some("01J9ZK3Q4R5S6T7V8W9XYZAGNT".into()));
    for (vm, agent) in [(&shared, None), (&own, own.agent_id.clone())] {
        let text = daemon_env(vm).unwrap();
        let vars: HashMap<&str, &str> = text.lines().filter_map(|l| l.split_once('=')).collect();
        let settings = SyncSettings::from_env(Transport::Vsock, |k| {
            vars.get(k).copied().map(str::to_string)
        });
        let s = settings.unwrap().unwrap();
        assert_eq!(s.config.user_id, vm.user_id);
        assert_eq!(s.config.vm_id, vm.id);
        assert_eq!(s.config.default_agent, agent);
    }
}

/// With an intermediate issuer under the bundle's root (as tls-init issues `vm-issuer` under the
/// dev CA), the drive's `tls.crt` is the leaf then the issuer, and that chain verifies against
/// the drive's bundle.
#[tokio::test]
async fn the_drive_certificate_chains_to_the_bundle_root() {
    let mut env = env();
    let dir = tempfile::tempdir().unwrap();
    let root_key = KeyPair::generate().unwrap();
    let root = CertifiedIssuer::self_signed(ca_params("test root"), root_key).unwrap();
    let issuer_key = KeyPair::generate().unwrap();
    let issuer = ca_params("vm-issuer")
        .signed_by(&issuer_key, &root)
        .unwrap();
    let write = |name: &str, pem: String| {
        let path = dir.path().join(name);
        std::fs::write(&path, pem).unwrap();
        path
    };
    env.cfg.issuer.cert = write("vm-issuer.crt", issuer.pem());
    env.cfg.issuer.key = write("vm-issuer.key", issuer_key.serialize_pem());
    env.cfg.issuer.bundle = write("bundle.pem", root.pem());
    let l = layout(&env);
    std::fs::create_dir_all(l.root()).unwrap();
    let mut guard = crate::driver::firecracker::launcher::test_guard(&l);
    write_config_drive(&LinuxHostTools, &env.cfg, &l, &spec(ID), &mut guard)
        .await
        .unwrap();
    guard.disarm();

    let pems = |text: String| -> Vec<Pem> {
        let all = Pem::iter_from_buffer(text.as_bytes()).collect::<Result<Vec<_>, _>>();
        all.unwrap()
    };
    let chain = pems(debugfs(&l.config_drive(), "cat /tls.crt"));
    let bundle = pems(debugfs(&l.config_drive(), "cat /bundle.pem"));
    assert_eq!((chain.len(), bundle.len()), (2, 1));
    let (leaf, ca) = (
        chain[0].parse_x509().unwrap(),
        chain[1].parse_x509().unwrap(),
    );
    let trusted = bundle[0].parse_x509().unwrap();
    assert_eq!(chain[1].contents, issuer.der().to_vec());
    leaf.verify_signature(Some(ca.public_key())).unwrap();
    ca.verify_signature(Some(trusted.public_key())).unwrap();
    assert_eq!(leaf.issuer(), ca.subject());
    assert_eq!(ca.issuer(), trusted.subject());
}

#[tokio::test]
async fn a_cold_boot_attaches_rootfs_workspace_the_read_only_config_drive_then_shared() {
    let env = env();
    let l = layout(&env);
    image(&env);
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let (server, seen) = serve_seen(&api, running);
    let d = ImageDriver::open(stand_in_cfg(&env, &api, ""))
        .await
        .unwrap();
    d.start(&spec(ID)).await.unwrap();
    let drives = drives(&seen);
    let ids: Vec<_> = drives.iter().map(|d| d["drive_id"].clone()).collect();
    assert_eq!(ids, ["rootfs", "workspace", "config", "shared"]);
    let read_only: Vec<_> = drives.iter().map(|d| d["is_read_only"].clone()).collect();
    assert_eq!(read_only, [false, false, true, false]);
    let root: Vec<_> = drives.iter().map(|d| d["is_root_device"].clone()).collect();
    assert_eq!(root, [true, false, false, false]);
    let path = PathBuf::from(drives[2]["path_on_host"].as_str().unwrap());
    assert_eq!(path, l.config_drive());
    assert!(path.is_file());
    let shared = PathBuf::from(drives[3]["path_on_host"].as_str().unwrap());
    assert_eq!(shared, l.shared_disk());
    assert!(shared.is_file());
    let vsock = seen
        .lock()
        .unwrap()
        .iter()
        .position(|r| r.starts_with("PUT /vsock"));
    let last_drive = seen
        .lock()
        .unwrap()
        .iter()
        .rposition(|r| r.starts_with("PUT /drives/"));
    assert!(last_drive < vsock, "the drives come before the vsock");
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}

/// A cold boot configures the VMM through an allow-list of API calls (machine, kernel, drives,
/// vsock, start) and never a network interface: the guest's only way out is the vsock relays.
/// A call outside the list, `PUT /network-interfaces/*` above all, fails this test, so adding a
/// network card needs this list (and its security review) to change with it.
#[tokio::test]
async fn a_cold_boot_configures_no_network_interface() {
    let env = env();
    image(&env);
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let (server, seen) = serve_seen(&api, running);
    let d = ImageDriver::open(stand_in_cfg(&env, &api, ""))
        .await
        .unwrap();
    d.start(&spec(ID)).await.unwrap();
    let calls: Vec<String> = seen
        .lock()
        .unwrap()
        .iter()
        .filter(|r| !r.starts_with("GET "))
        .map(|r| r.split(' ').take(2).collect::<Vec<_>>().join(" "))
        .collect();
    let allowed = [
        "PUT /machine-config",
        "PUT /boot-source",
        "PUT /drives/rootfs",
        "PUT /drives/workspace",
        "PUT /drives/config",
        "PUT /drives/shared",
        "PUT /vsock",
        "PUT /actions",
    ];
    let outside: Vec<_> = calls
        .iter()
        .filter(|c| !allowed.contains(&c.as_str()))
        .collect();
    assert!(
        outside.is_empty(),
        "API calls outside the allow-list: {outside:?} of {calls:?}"
    );
    assert!(
        calls.iter().all(|c| !c.contains("network")),
        "a network interface was configured: {calls:?}"
    );
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}

/// A snapshot whose identity is not due restores over the config drive and expiry record as
/// they are: nothing is minted, since the restored daemon keeps the certificate it booted with.
#[tokio::test]
async fn a_restore_keeps_the_config_drive_and_mints_nothing() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    let record = std::fs::read(l.identity_expiry()).unwrap();
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let (server, seen) = serve_seen(&api, running);
    let d = ImageDriver::open(stand_in_cfg(&env, &api, ""))
        .await
        .unwrap();
    d.restore(&spec(ID)).await.unwrap();
    let loads = seen
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.starts_with("PUT /snapshot/load"))
        .count();
    assert_eq!(loads, 1);
    assert_eq!(std::fs::read(l.config_drive()).unwrap(), b"config");
    assert_eq!(std::fs::read(l.identity_expiry()).unwrap(), record);
    assert!(!l.config_staging().exists());
    assert!(drives(&seen).is_empty(), "a restore configures no drive");
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}

/// A snapshot that does not name the config drive (taken before it existed), or whose drive is
/// gone, is refused before any VMM is launched; the restore then cold-boots the VM with a fresh
/// config drive, keeping the workspace volume and dropping the snapshot.
#[tokio::test]
async fn a_snapshot_without_its_config_drive_cold_boots() {
    for drive_gone in [false, true] {
        let env = env();
        let l = layout(&env);
        hibernated(&l, true);
        if drive_gone {
            std::fs::remove_file(l.config_drive()).unwrap();
        } else {
            std::fs::write(l.snapshot_vmstate(), b"vmstate").unwrap();
        }
        image(&env);
        let api = env.cfg.image_dir.with_file_name("api.sock");
        let (server, seen) = serve_seen(&api, running);
        let d = ImageDriver::open(stand_in_cfg(&env, &api, ""))
            .await
            .unwrap();
        let volume = std::fs::read(l.workspace()).unwrap();
        let restored = d.restore(&spec(ID)).await.unwrap();
        assert_eq!(
            restored,
            Restored::ColdBoot(ColdBootReason::SnapshotRefused),
            "drive_gone={drive_gone}"
        );
        let requests = seen.lock().unwrap().clone();
        assert!(
            !requests.iter().any(|r| r.contains("/snapshot/load")),
            "{requests:?}"
        );
        assert!(!archive::has_snapshot(&l), "the snapshot is dropped");
        assert!(!l.snapshot_consumed().exists());
        assert_eq!(std::fs::read(l.workspace()).unwrap(), volume);
        assert_eq!(std::fs::read_to_string(l.volume_id()).unwrap(), "VOL1");
        assert!(debugfs(&l.config_drive(), "cat /tls.crt").contains("BEGIN CERTIFICATE"));
        assert_eq!(d.observe(&spec(ID)).await.unwrap().vmm, VmmState::Running);
        d.stop(&spec(ID)).await.unwrap();
        server.abort();
    }
}

/// With no VM CA configured the drive has no `magnet-ca.crt`; with one, it holds the
/// certificate (0644) and nothing else of the configured file, never its private key.
#[tokio::test]
async fn the_vm_ca_certificate_is_staged_only_when_configured_and_never_a_key() {
    let mut env = env();
    let l = layout(&env);
    std::fs::create_dir_all(l.root()).unwrap();
    let build = |cfg: FirecrackerConfig| {
        let (l, vm) = (l.clone(), spec(ID));
        async move {
            let mut guard = crate::driver::firecracker::launcher::test_guard(&l);
            let built = write_config_drive(&LinuxHostTools, &cfg, &l, &vm, &mut guard).await;
            guard.disarm();
            built
        }
    };
    build(env.cfg.clone()).await.unwrap();
    let listing = debugfs(&l.config_drive(), "ls -l /");
    assert!(!listing.contains(VM_CA_FILE), "{listing}");

    let key = KeyPair::generate().unwrap();
    let cert = ca_params("vm ca").self_signed(&key).unwrap().pem();
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("vm-ca.pem");
    // A key after the certificate: the config accepts neither, and staging re-checks.
    std::fs::write(&source, format!("{cert}{}", key.serialize_pem())).unwrap();
    env.cfg.issuer.vm_ca_cert = Some(source.clone());
    let err = build(env.cfg.clone()).await.unwrap_err();
    assert!(err.message().contains("VM CA certificate"), "{err}");

    std::fs::write(&source, format!("{cert}\n")).unwrap();
    build(env.cfg.clone()).await.unwrap();
    let drive = l.config_drive();
    assert_eq!(
        debugfs(&drive, "cat /magnet-ca.crt"),
        cert.trim_end().to_string() + "\n"
    );
    let stat = debugfs(&drive, "stat /magnet-ca.crt");
    assert!(stat.contains("Mode:  0644"), "{stat}");
    assert!(!debugfs(&drive, "cat /magnet-ca.crt").contains("PRIVATE KEY"));
}

/// With no extra CAs configured the drive has no `extra-ca.crt` and `magnet-ca.crt` is staged as
/// before; with a file of two CAs and a key, staging is refused; with two CAs alone the drive
/// holds exactly both certificates (0644) and `magnet-ca.crt` is unchanged.
#[tokio::test]
async fn the_extra_cas_are_staged_only_when_configured_and_never_a_key() {
    let mut env = env();
    let l = layout(&env);
    std::fs::create_dir_all(l.root()).unwrap();
    let build = |cfg: FirecrackerConfig| {
        let (l, vm) = (l.clone(), spec(ID));
        async move {
            let mut guard = crate::driver::firecracker::launcher::test_guard(&l);
            let built = write_config_drive(&LinuxHostTools, &cfg, &l, &vm, &mut guard).await;
            guard.disarm();
            built
        }
    };
    let dir = tempfile::tempdir().unwrap();
    let vm_ca_key = KeyPair::generate().unwrap();
    let vm_ca = ca_params("vm ca").self_signed(&vm_ca_key).unwrap().pem();
    let vm_ca_file = dir.path().join("vm-ca.pem");
    std::fs::write(&vm_ca_file, &vm_ca).unwrap();
    env.cfg.issuer.vm_ca_cert = Some(vm_ca_file);
    build(env.cfg.clone()).await.unwrap();
    let drive = l.config_drive();
    let listing = debugfs(&drive, "ls -l /");
    assert!(!listing.contains(EXTRA_CA_FILE), "{listing}");
    let magnet_ca = debugfs(&drive, "cat /magnet-ca.crt");
    assert_eq!(magnet_ca, vm_ca.trim_end().to_string() + "\n");

    let keys = [KeyPair::generate().unwrap(), KeyPair::generate().unwrap()];
    let [first, second] = [("first ca", &keys[0]), ("second ca", &keys[1])]
        .map(|(cn, key)| ca_params(cn).self_signed(key).unwrap().pem());
    let source = dir.path().join("extra-ca.pem");
    env.cfg.issuer.extra_ca_certs = Some(source.clone());
    // A key after the certificates: the config accepts neither, and staging re-checks.
    std::fs::write(
        &source,
        format!("{first}{second}{}", keys[0].serialize_pem()),
    )
    .unwrap();
    let err = build(env.cfg.clone()).await.unwrap_err();
    assert!(err.message().contains("extra CA certificates"), "{err}");

    std::fs::write(&source, format!("junk\n{first}\n{second}\n")).unwrap();
    build(env.cfg.clone()).await.unwrap();
    let staged = debugfs(&drive, "cat /extra-ca.crt");
    assert_eq!(
        staged,
        format!("{}\n{}\n", first.trim_end(), second.trim_end())
    );
    let stat = debugfs(&drive, "stat /extra-ca.crt");
    assert!(stat.contains("Mode:  0644"), "{stat}");
    assert_eq!(debugfs(&drive, "cat /magnet-ca.crt"), magnet_ca);
}

/// The issuer certificate and the trust bundle are copied to the drive from the host's files,
/// but only their certificates: text around them is dropped, and a file that holds a key, or
/// anything that is not a certificate, makes the build fail with nothing left on the drive path.
#[tokio::test]
async fn only_certificates_of_the_issuer_and_bundle_files_reach_the_drive() {
    let env = env();
    let l = layout(&env);
    std::fs::create_dir_all(l.root()).unwrap();
    let build = |cfg: FirecrackerConfig| {
        let (l, vm) = (l.clone(), spec(ID));
        async move {
            let mut guard = crate::driver::firecracker::launcher::test_guard(&l);
            let built = write_config_drive(&LinuxHostTools, &cfg, &l, &vm, &mut guard).await;
            guard.disarm();
            built
        }
    };
    let (cert, key) = (&env.cfg.issuer.cert, &env.cfg.issuer.key);
    let (cert_pem, key_pem) = (read(cert).await.unwrap(), read(key).await.unwrap());
    let original = env.cfg.clone();
    let bundle_file = env.cfg.issuer.bundle.clone();
    let issuer_file = env.cfg.issuer.cert.clone();

    // Text around the certificates is dropped, so none of it reaches the guest.
    std::fs::write(
        &bundle_file,
        format!("# comment\n{cert_pem}\ntrailing text\n"),
    )
    .unwrap();
    std::fs::write(&issuer_file, format!("# issuer\n{cert_pem}")).unwrap();
    build(env.cfg.clone()).await.unwrap();
    let drive = l.config_drive();
    assert_eq!(
        debugfs(&drive, "cat /bundle.pem"),
        cert_pem.trim_end().to_string() + "\n"
    );
    let chain = debugfs(&drive, "cat /tls.crt");
    assert!(!chain.contains("# issuer"), "{chain}");
    assert_eq!(chain.matches("BEGIN CERTIFICATE").count(), 2, "{chain}");
    for staged in ["bundle.pem", "tls.crt", "vm-daemon.env"] {
        assert!(
            !debugfs(&drive, &format!("cat /{staged}")).contains("PRIVATE KEY"),
            "{staged}"
        );
    }
    let before = debugfs(&drive, "cat /tls.key");

    // A key in either file refuses the build: the drive is left as it was, with no staging.
    for (file, what) in [
        (&bundle_file, "trust bundle"),
        (&issuer_file, "issuer CA certificate"),
    ] {
        std::fs::write(file, format!("{cert_pem}{key_pem}")).unwrap();
        let err = build(env.cfg.clone()).await.unwrap_err();
        assert!(err.message().contains(what), "{err}");
        assert!(!l.config_staging().exists());
        assert_eq!(
            debugfs(&drive, "cat /tls.key"),
            before,
            "{what}: the old drive stays"
        );
        std::fs::write(file, &cert_pem).unwrap();
    }
    build(original).await.unwrap();
}
