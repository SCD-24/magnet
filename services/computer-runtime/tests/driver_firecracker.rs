//! The driver contract against real Firecracker microVMs. Built only with
//! `--features firecracker-it`; it needs a KVM host and a guest image, and fails (never skips)
//! when they are missing.
//!
//! Environment:
//! - `FIRECRACKER_IT_BIN` (required): absolute path of the `firecracker` binary.
//! - `FIRECRACKER_IT_IMAGE_DIR` (required): absolute directory holding the image as
//!   `<dir>/<image>/vmlinux` and `<dir>/<image>/rootfs.ext4`.
//! - `FIRECRACKER_IT_IMAGE` (required): the image version the VMs boot (`<image>` above).
//! - `FIRECRACKER_IT_JAILER` (optional): absolute path of the `jailer` binary. When set, VMs run
//!   jailed, each VMM in its own empty network namespace (`FIRECRACKER_NETWORK=true`, needs
//!   root); when unset, unjailed and without a namespace (`FIRECRACKER_NETWORK=false`). The
//!   guest has no network interface either way: it reaches the host over vsock only.
//! - `FIRECRACKER_IT_JAILER_UID`, `FIRECRACKER_IT_JAILER_GID` (required with the jailer): the
//!   uid and gid Firecracker drops to.
//! - `FIRECRACKER_IT_MEM_MIB` (optional, default 256): guest memory per VM.
//! - `FIRECRACKER_IT_BOOT_ARGS` (optional): kernel command line, default the driver's.
//!
//! `/dev/kvm` must be readable and writable. Each case gets fresh state and archive directories
//! (the archive one with its cold-tier marker) under the system temp directory (`TMPDIR`), one
//! vCPU and a 1 GiB workspace volume per VM.
mod common;

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::driver_contract::{contract_tests, Rig};
use computer_runtime::driver::firecracker::archive;
use computer_runtime::driver::firecracker::config::FirecrackerConfig;
use computer_runtime::driver::firecracker::layout::VmLayout;
use computer_runtime::driver::firecracker::FirecrackerDriver;
use computer_runtime::driver::{Observe, VmSpec, VmmState};

/// How long a `start` may take to show its VMM.
const VMM_WAIT: Duration = Duration::from_secs(120);
/// How long a killed VMM may take to disappear.
const GONE_WAIT: Duration = Duration::from_secs(10);
/// How often the waits poll.
const POLL: Duration = Duration::from_millis(1);

/// A Firecracker driver over its own temp directories.
struct FirecrackerRig {
    driver: Arc<FirecrackerDriver>,
    image: String,
    _dirs: tempfile::TempDir,
}

fn env(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|v| !v.is_empty())
}

fn required(key: &str) -> String {
    env(key).unwrap_or_else(|| {
        panic!("{key} is not set; see tests/driver_firecracker.rs for the variables")
    })
}

fn assert_file(path: &Path, what: &str) {
    assert!(path.is_file(), "{what} {} is missing", path.display());
}

impl FirecrackerRig {
    async fn new() -> Self {
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open("/dev/kvm")
            .unwrap_or_else(|e| panic!("/dev/kvm is not usable read-write: {e}"));
        let image = required("FIRECRACKER_IT_IMAGE");
        let image_dir = required("FIRECRACKER_IT_IMAGE_DIR");
        for file in ["vmlinux", "rootfs.ext4"] {
            assert_file(&Path::new(&image_dir).join(&image).join(file), "image file");
        }
        let dirs = tempfile::tempdir().unwrap();
        let (state, archive) = (dirs.path().join("state"), dirs.path().join("archive"));
        std::fs::create_dir(&archive).unwrap();
        std::fs::write(archive.join(archive::COLD_TIER_MARKER), b"").unwrap();
        let jailer = env("FIRECRACKER_IT_JAILER");
        let mut vars = HashMap::from([
            ("FIRECRACKER_BIN", required("FIRECRACKER_IT_BIN")),
            ("FIRECRACKER_IMAGE_DIR", image_dir),
            ("FIRECRACKER_STATE_DIR", path(&state)),
            ("FIRECRACKER_ARCHIVE_DIR", path(&archive)),
            ("FIRECRACKER_NETWORK", jailer.is_some().to_string()),
            ("FIRECRACKER_VCPUS", "1".into()),
            ("FIRECRACKER_WORKSPACE_GIB", "1".into()),
            (
                "FIRECRACKER_MEM_MIB",
                env("FIRECRACKER_IT_MEM_MIB").unwrap_or_else(|| "256".into()),
            ),
        ]);
        vars.extend(issuer(dirs.path()));
        assert_file(Path::new(&vars["FIRECRACKER_BIN"]), "FIRECRACKER_IT_BIN");
        if let Some(bin) = jailer {
            assert_file(Path::new(&bin), "FIRECRACKER_IT_JAILER");
            vars.insert("FIRECRACKER_JAILER_BIN", bin);
            vars.insert(
                "FIRECRACKER_JAILER_UID",
                required("FIRECRACKER_IT_JAILER_UID"),
            );
            vars.insert(
                "FIRECRACKER_JAILER_GID",
                required("FIRECRACKER_IT_JAILER_GID"),
            );
        }
        if let Some(args) = env("FIRECRACKER_IT_BOOT_ARGS") {
            vars.insert("FIRECRACKER_BOOT_ARGS", args);
        }
        let cfg = FirecrackerConfig::from_lookup(|k| vars.get(k).cloned())
            .unwrap_or_else(|e| panic!("invalid FIRECRACKER_IT_* configuration: {e:?}"));
        let driver = FirecrackerDriver::new(cfg)
            .await
            .unwrap_or_else(|e| panic!("the Firecracker driver did not start: {e}"));
        Self {
            driver: Arc::new(driver),
            image,
            _dirs: dirs,
        }
    }
}

/// Writes a throwaway issuer CA and trust bundle (the CA itself) into `dir`; returns the
/// variables naming them.
fn issuer(dir: &Path) -> [(&'static str, String); 3] {
    let mut params = rcgen::CertificateParams::new(vec![]).unwrap();
    params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    let key = rcgen::KeyPair::generate().unwrap();
    let cert = params.self_signed(&key).unwrap();
    let write = |name: &str, pem: String| {
        std::fs::write(dir.join(name), pem).unwrap();
        path(&dir.join(name))
    };
    [
        ("VM_ISSUER_CA_CERT", write("issuer-ca.pem", cert.pem())),
        (
            "VM_ISSUER_CA_KEY",
            write("issuer-ca.key", key.serialize_pem()),
        ),
        ("COMPUTER_TLS_BUNDLE", write("bundle.pem", cert.pem())),
    ]
}

fn path(p: &Path) -> String {
    p.to_str().expect("temp paths are UTF-8").into()
}

/// Whether `pid` names a process that has not exited (a zombie has).
fn running(pid: u32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
        let state = stat.rsplit(')').next().unwrap_or("").trim_start();
        !state.starts_with('Z')
    })
}

impl Rig for FirecrackerRig {
    type Driver = FirecrackerDriver;

    fn driver(&self) -> Arc<FirecrackerDriver> {
        self.driver.clone()
    }

    fn image(&self) -> String {
        self.image.clone()
    }

    fn slow_down(&self) {}

    fn speed_up(&self) {}

    /// Polls `observe` until the VMM shows, then reads its pidfile.
    async fn mid_call(&self, vm: &VmSpec) -> Option<u32> {
        let deadline = Instant::now() + VMM_WAIT;
        while self.driver.observe(vm).await.unwrap().vmm == VmmState::None {
            assert!(
                Instant::now() < deadline,
                "vm {}: no VMM within {VMM_WAIT:?}",
                vm.id
            );
            tokio::time::sleep(POLL).await;
        }
        let layout = VmLayout::new(self.driver.config(), &vm.id).unwrap();
        std::fs::read_to_string(layout.pidfile())
            .ok()
            .and_then(|s| s.trim().parse().ok())
    }

    async fn assert_gone(&self, pid: Option<u32>) {
        let pid = pid.expect("the abandoned start recorded no VMM pid");
        let deadline = Instant::now() + GONE_WAIT;
        while running(pid) {
            assert!(
                Instant::now() < deadline,
                "VMM {pid} of the abandoned start still runs after {GONE_WAIT:?}"
            );
            tokio::time::sleep(POLL).await;
        }
    }
}

contract_tests!(
    #[tokio::test]
    FirecrackerRig::new().await
);
