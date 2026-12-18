//! Tests of `renewal.rs`: the expiry record against a clock, and restores (local and from cold
//! storage) of a VM whose identity is due, which cold-boot and keep the workspace.

use super::super::archive::{self, tests::env, tests::hibernated};
use super::super::identity::VALIDITY;
use super::super::ops::tests::{image, stand_in_cfg};
use super::super::tests::{layout, running, serve_seen, spec, Seen, ID};
use super::super::ImageDriver;
use super::*;
use crate::driver::{ColdBootReason, Restored, VmDriver};

/// Records an identity expiring `secs` seconds from now (in the past when negative).
pub(crate) fn expires_in(layout: &VmLayout, secs: i64) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let at = now.checked_add_signed(secs).unwrap();
    std::fs::write(layout.identity_expiry(), format!("{at}\n")).unwrap();
}

/// How many requests of the stand-in API start with `prefix`.
fn count(seen: &Seen, prefix: &str) -> usize {
    let seen = seen.lock().unwrap();
    seen.iter().filter(|r| r.starts_with(prefix)).count()
}

/// The guest reports a leaf as expiring within the margin the host renews at; were they to
/// differ, the daemon's report and the host's cold boot would disagree about the same leaf.
#[test]
fn the_renewal_margins_of_host_and_guest_agree() {
    assert_eq!(
        RENEWAL_MARGIN,
        vm_daemon::post_restore::IDENTITY_RENEWAL_MARGIN
    );
}

#[tokio::test]
async fn the_record_is_due_when_missing_unreadable_expired_or_within_the_margin() {
    let env = env();
    let l = layout(&env);
    std::fs::create_dir_all(l.root()).unwrap();
    let now = UNIX_EPOCH + Duration::from_hours(500_000);
    assert_eq!(due(&l, now).unwrap(), Some(Due::Unrecorded));
    std::fs::write(l.identity_expiry(), b"soon").unwrap();
    assert_eq!(due(&l, now).unwrap(), Some(Due::Unrecorded));
    let second = Duration::from_secs(1);
    for (not_after, want) in [
        (now - second, Some(Due::Expired)),
        (now, Some(Due::Expired)),
        (now + RENEWAL_MARGIN, Some(Due::Expiring)),
        (now + RENEWAL_MARGIN + second, None),
        (now + VALIDITY, None),
    ] {
        record(&l, not_after).await.unwrap();
        assert_eq!(due(&l, now).unwrap(), want, "{not_after:?}");
    }
    assert!(!l.identity_expiry().with_extension("tmp").exists());
}

/// A snapshot whose identity has expired, expires within the margin, or was never recorded (a
/// snapshot from before records existed) is not restored: the VM cold-boots with a new identity
/// and keeps its workspace, and the snapshot is gone.
#[tokio::test]
async fn a_restore_of_an_identity_due_for_renewal_cold_boots_and_keeps_the_workspace() {
    for expiry in [Some(-60), Some(3600), None] {
        let env = env();
        let l = layout(&env);
        hibernated(&l, true);
        match expiry {
            Some(secs) => expires_in(&l, secs),
            None => std::fs::remove_file(l.identity_expiry()).unwrap(),
        }
        image(&env);
        let api = env.cfg.image_dir.with_file_name("api.sock");
        let (server, seen) = serve_seen(&api, running);
        let d = ImageDriver::open(stand_in_cfg(&env, &api, ""))
            .await
            .unwrap();
        assert!(d.renewal_due(&spec(ID)).await.unwrap().is_some());
        assert_eq!(
            d.restore(&spec(ID)).await.unwrap(),
            Restored::ColdBoot(ColdBootReason::IdentityRenewal)
        );
        assert_eq!(count(&seen, "PUT /snapshot/load"), 0, "{expiry:?}");
        assert_eq!(count(&seen, "PUT /drives/"), 4, "a cold boot");
        assert!(!archive::has_snapshot(&l) && !l.snapshot_consumed().exists());
        assert!(l.workspace().exists());
        assert_eq!(std::fs::read_to_string(l.volume_id()).unwrap(), "VOL1");
        assert_ne!(std::fs::read(l.config_drive()).unwrap(), b"config");
        assert_eq!(d.renewal_due(&spec(ID)).await.unwrap(), None);
        d.stop(&spec(ID)).await.unwrap();
        server.abort();
    }
}

/// From cold storage, a snapshot whose identity is due is not fetched: the VM cold-boots with
/// the archived workspace.
#[tokio::test]
async fn an_archived_snapshot_due_for_renewal_is_left_and_the_vm_cold_boots() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    expires_in(&l, -60);
    image(&env);
    let api = env.cfg.image_dir.with_file_name("api.sock");
    let (server, seen) = serve_seen(&api, running);
    let d = ImageDriver::open(stand_in_cfg(&env, &api, ""))
        .await
        .unwrap();
    d.archive(&spec(ID)).await.unwrap();
    assert!(!l.workspace().exists());
    let restored = d.restore_archived(&spec(ID)).await.unwrap();
    assert_eq!(
        restored,
        Restored::ColdBoot(ColdBootReason::IdentityRenewal)
    );
    assert_eq!(count(&seen, "PUT /snapshot/load"), 0);
    assert_eq!(count(&seen, "PUT /drives/"), 4, "a cold boot");
    assert!(!l.snapshot_vmstate().exists() && !l.snapshot_mem().exists());
    assert_eq!(std::fs::read_to_string(l.volume_id()).unwrap(), "VOL1");
    assert!(archive::complete(&env.cfg, ID).unwrap().is_none());
    assert_eq!(due(&l, SystemTime::now()).unwrap(), None);
    d.stop(&spec(ID)).await.unwrap();
    server.abort();
}
