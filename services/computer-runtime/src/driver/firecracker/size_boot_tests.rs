//! A cold boot at a size, with a stand-in `firecracker` and API but a real volume. No guest runs.

use super::super::archive::tests::{env, hibernated, Env};
use super::super::grow::filesystem_bytes;
use super::super::ops::tests::{image, stand_in_cfg};
use super::super::tests::{layout, running, serve_seen, spec, Seen, ID};
use super::super::FirecrackerDriver;
use crate::driver::{DriverErrorKind, VmDriver, VmSpec};
use crate::size::BootSize;

const GIB: u64 = 1 << 30;

fn sized(size: BootSize) -> VmSpec {
    VmSpec {
        size: Some(size),
        ..spec(ID)
    }
}

/// A driver over stand-ins whose default workspace is 1 GiB, with the requests its API saw.
async fn driver(env: &Env) -> (FirecrackerDriver, Seen, tokio::task::JoinHandle<()>) {
    image(env);
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let (server, seen) = serve_seen(&api, running);
    let mut cfg = stand_in_cfg(env, &api, "");
    cfg.workspace_gib = 1;
    (FirecrackerDriver::open(cfg).await.unwrap(), seen, server)
}

/// The last `PUT /machine-config` the API saw.
fn machine(seen: &Seen) -> String {
    let seen = seen.lock().unwrap();
    let mut configs = seen.iter().filter(|r| r.starts_with("PUT /machine-config"));
    configs.next_back().unwrap().clone()
}

#[tokio::test]
async fn a_boot_uses_its_size_and_only_ever_grows_the_volume() {
    let env = env();
    let l = layout(&env);
    let (d, seen, server) = driver(&env).await;

    let small = BootSize {
        vcpus: Some(4),
        mem_mib: Some(256),
        ..BootSize::default()
    };
    d.start(&sized(small)).await.unwrap();
    assert!(machine(&seen).contains(r#""vcpu_count":4"#), "{seen:?}");
    assert!(machine(&seen).contains(r#""mem_size_mib":256"#), "{seen:?}");
    assert_eq!(std::fs::metadata(l.workspace()).unwrap().len(), GIB);
    assert_eq!(d.workspace_gib(&spec(ID)).await.unwrap(), Some(1));

    let large = BootSize {
        workspace_gib: Some(2),
        ..BootSize::default()
    };
    d.reset(&sized(large)).await.unwrap();
    assert_eq!(filesystem_bytes(&l.workspace()).unwrap(), Some(2 * GIB));
    assert!(machine(&seen).contains(r#""vcpu_count":2"#), "the default");

    d.reset(&sized(BootSize::default())).await.unwrap();
    assert_eq!(std::fs::metadata(l.workspace()).unwrap().len(), 2 * GIB);

    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn a_new_volume_starts_at_its_size_and_an_unsized_boot_leaves_a_volume_alone() {
    let env = env();
    let l = layout(&env);
    let (d, _seen, server) = driver(&env).await;
    let large = BootSize {
        workspace_gib: Some(2),
        ..BootSize::default()
    };
    d.start(&sized(large)).await.unwrap();
    assert_eq!(filesystem_bytes(&l.workspace()).unwrap(), Some(2 * GIB));
    d.stop(&spec(ID)).await.unwrap();

    // The file of a stand-in volume is not a filesystem: no size, no tool ever looks at it.
    std::fs::write(l.workspace(), b"as it was").unwrap();
    d.reset(&spec(ID)).await.unwrap();
    assert_eq!(std::fs::read(l.workspace()).unwrap(), b"as it was");
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn memory_the_host_lacks_fails_before_any_vmm_or_snapshot_is_touched() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    let (d, seen, server) = driver(&env).await;
    let vast = BootSize {
        mem_mib: Some(u32::MAX),
        ..BootSize::default()
    };
    let e = d.start(&sized(vast)).await.unwrap_err();
    assert_eq!(e.kind(), DriverErrorKind::HostMemoryInsufficient);
    assert!(e.message().starts_with("host_memory_insufficient"), "{e}");
    assert_eq!(seen.lock().unwrap().len(), 0, "no VMM");
    assert!(l.snapshot_dir().exists(), "the snapshot stays");
    server.abort();
}

#[tokio::test]
async fn a_grow_that_fails_fails_the_boot_unless_it_is_best_effort() {
    let env = env();
    let l = layout(&env);
    let (d, _seen, server) = driver(&env).await;
    std::fs::create_dir_all(l.root()).unwrap();
    std::fs::write(l.workspace(), vec![0u8; 8192]).unwrap();
    let mut large = BootSize {
        workspace_gib: Some(2),
        ..BootSize::default()
    };

    let e = d.start(&sized(large)).await.unwrap_err();
    assert_eq!(e.kind(), DriverErrorKind::WorkspaceGrowFailed);
    assert_eq!(std::fs::metadata(l.workspace()).unwrap().len(), 8192);

    large.grow_best_effort = true;
    d.start(&sized(large)).await.unwrap();
    assert_eq!(std::fs::metadata(l.workspace()).unwrap().len(), 8192);
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn a_snapshot_restore_keeps_its_old_size_and_never_resizes() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    let before = std::fs::read(l.workspace()).unwrap();
    let (d, seen, server) = driver(&env).await;
    let large = BootSize {
        vcpus: Some(4),
        workspace_gib: Some(2),
        ..BootSize::default()
    };
    d.restore(&sized(large)).await.unwrap();
    assert_eq!(std::fs::read(l.workspace()).unwrap(), before);
    let configured = seen.lock().unwrap().clone();
    assert!(!configured.iter().any(|r| r.contains("/machine-config")));
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}
