//! Tests of `layout.rs`: id and version validation, and the host and API paths.

use super::super::config::tests::{base_env, parse};
use super::*;

const ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";

fn cfg(jailed: bool) -> FirecrackerConfig {
    let mut env = base_env();
    if jailed {
        env.insert("FIRECRACKER_JAILER_BIN", "/opt/fc/bin/jailer".into());
        env.insert("FIRECRACKER_JAILER_UID", "1000".into());
        env.insert("FIRECRACKER_JAILER_GID", "1000".into());
    }
    parse(&env).unwrap()
}

#[test]
fn vm_ids_are_restricted_to_the_ulid_alphabet() {
    assert!(validate_vm_id(ID).is_ok());
    assert!(validate_vm_id(&"Z".repeat(64)).is_ok());
    for bad in [
        "",
        "../etc",
        "a/b",
        "01j9zk3q4r5s6t7v8w9xyzabcd",
        "01J9ZK3Q4R5S6T7V8W9XYZABCI",
        "01J9 ZK",
        "01J9-ZK",
        "01J9ZK\0",
        &"Z".repeat(65),
    ] {
        assert!(validate_vm_id(bad).is_err(), "{bad:?}");
    }
}

#[test]
fn image_versions_are_single_path_components() {
    for good in ["base-1", "v1.17.0", "img_2"] {
        assert!(validate_image_version(good).is_ok(), "{good:?}");
    }
    for bad in [
        "",
        ".",
        "..",
        ".hidden",
        "a/b",
        "../x",
        "a b",
        &"a".repeat(65),
    ] {
        assert!(validate_image_version(bad).is_err(), "{bad:?}");
    }
}

#[test]
fn unjailed_api_paths_are_host_paths() {
    let layout = VmLayout::new(&cfg(false), ID).unwrap();
    let root = PathBuf::from(format!("/var/lib/magnet/firecracker/{ID}/root"));
    assert_eq!(layout.root(), root);
    assert_eq!(layout.vm_dir(), root.parent().unwrap());
    assert!(!layout.jailed());
    assert_eq!(layout.workspace(), root.join("workspace.ext4"));
    assert_eq!(layout.snapshot_mem(), root.join("snapshot/mem"));
    assert_eq!(layout.api_socket(), root.join("run/api.sock"));
    assert_eq!(layout.pidfile(), root.join("run/firecracker.pid"));
    assert_eq!(
        layout.api_path(&layout.workspace()).unwrap(),
        layout.workspace()
    );
    assert_eq!(
        layout.api_path(&layout.vsock_socket()).unwrap(),
        root.join("run/vsock.sock")
    );
}

#[test]
fn jailed_api_paths_are_chroot_relative() {
    let layout = VmLayout::new(&cfg(true), ID).unwrap();
    assert!(layout.jailed());
    let api = |p: PathBuf| layout.api_path(&p).unwrap();
    assert_eq!(api(layout.workspace()), PathBuf::from("/workspace.ext4"));
    assert_eq!(api(layout.rootfs()), PathBuf::from("/rootfs.ext4"));
    assert_eq!(api(layout.config_drive()), PathBuf::from("/config.ext4"));
    assert_eq!(api(layout.shared_disk()), PathBuf::from("/shared.ext4"));
    assert_eq!(layout.config_staging(), layout.root().join("config.d"));
    assert_eq!(
        api(layout.snapshot_vmstate()),
        PathBuf::from("/snapshot/vmstate")
    );
    assert_eq!(api(layout.api_socket()), PathBuf::from("/run/api.sock"));
    assert_eq!(api(layout.vsock_socket()), PathBuf::from("/run/vsock.sock"));
    assert_eq!(
        api(layout.relay_socket(4212)),
        PathBuf::from("/run/vsock.sock_4212")
    );
    assert!(layout.api_path(Path::new("/etc/passwd")).is_err());
}

#[test]
fn image_and_archive_paths_validate_their_components() {
    let cfg = cfg(false);
    assert_eq!(
        image_rootfs(&cfg, "base-1").unwrap(),
        PathBuf::from("/opt/fc/images/base-1/rootfs.ext4")
    );
    assert_eq!(
        image_kernel(&cfg, "base-1").unwrap(),
        PathBuf::from("/opt/fc/images/base-1/vmlinux")
    );
    assert!(image_kernel(&cfg, "..").is_err());
    assert_eq!(
        archive_dir(&cfg, ID).unwrap(),
        PathBuf::from(format!("/mnt/cold/{ID}"))
    );
    assert!(archive_dir(&cfg, "../x").is_err());
    assert!(VmLayout::new(&cfg, "../../etc").is_err());
}

#[test]
fn a_state_dir_too_deep_for_unix_sockets_is_refused() {
    let mut cfg = cfg(false);
    cfg.state_dir = PathBuf::from(format!("/{}", "d".repeat(60)));
    assert!(VmLayout::new(&cfg, ID).is_err());
}

/// The check covers the pending relay paths, the longest: a relay socket of exactly
/// `MAX_SOCKET_PATH` bytes is refused (its pending path does not fit); a layout whose
/// pending path is exactly that long is accepted, and every listed path fits.
#[test]
fn the_socket_path_check_covers_the_relay_sockets() {
    let mut cfg = cfg(false);
    let rest = format!("/firecracker/{ID}/root/run/vsock.sock_4241").len();
    cfg.state_dir = PathBuf::from(format!("/{}", "d".repeat(MAX_SOCKET_PATH - rest - 1)));
    let refused = VmLayout::new(&cfg, ID);
    assert!(
        refused.is_err(),
        "a 107-byte relay socket has no room for its pending path"
    );
    cfg.state_dir = PathBuf::from(format!("/{}", "d".repeat(MAX_SOCKET_PATH - rest - 5)));
    let fits = VmLayout::new(&cfg, ID).unwrap();
    assert_eq!(fits.relay_pending(4241).as_os_str().len(), MAX_SOCKET_PATH);
    let sockets = fits.sockets();
    assert_eq!(sockets.len(), 8);
    for port in [4241, 4212, 4243] {
        assert!(sockets.contains(&fits.relay_socket(port)), "{port}");
        assert!(sockets.contains(&fits.relay_pending(port)), "{port}.tmp");
    }
    assert!(sockets
        .iter()
        .all(|s| s.as_os_str().len() <= MAX_SOCKET_PATH));
}

#[test]
fn owner_ids_are_non_empty_ascii_alphanumerics() {
    assert_eq!(validate_owner_id("User42").unwrap(), "User42");
    for bad in ["", "a b", "a\n", "a-b", "é"] {
        assert!(validate_owner_id(bad).is_err(), "{bad:?}");
    }
    let l = VmLayout::new(&cfg(false), ID).unwrap();
    assert_eq!(l.owner_file(), l.root().join("owner"));
}
