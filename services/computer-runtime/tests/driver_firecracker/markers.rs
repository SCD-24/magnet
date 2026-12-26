use std::time::Duration;

use computer_runtime::clock::{Clock, SystemClock};
use computer_runtime::vm_programs::RESTORE_FELL_BACK_EVENT;

use crate::fallback::flip_last_byte;
use crate::guest::{Desktop, Guest};

const HIBERNATED_FOR: Duration = Duration::from_secs(10);
const MAX_CLOCK_SKEW_S: i64 = 2;
const HOME_MARKER: &str = "$HOME/magnet-it-marker";
const PROFILE_MARKER: &str = "$HOME/.config/chromium-profile/magnet-it-marker";

struct Marked {
    guest: Guest,
    desktop: Desktop,
    marker: String,
    boot_id: String,
}

async fn boot_id(guest: &Guest, desktop: &Desktop) -> String {
    guest
        .sh(desktop, "cat /proc/sys/kernel/random/boot_id")
        .await
}

impl Marked {
    async fn new() -> Self {
        let guest = Guest::boot().await;
        let desktop = guest.open_desktop().await;
        guest.open_browser(&desktop, "about:blank").await;
        let marker = ulid::Ulid::generate().to_string();
        let write = format!(
            "echo {marker} > \"{HOME_MARKER}\" && echo {marker} > \"{PROFILE_MARKER}\" && sync"
        );
        guest.sh(&desktop, &write).await;
        let boot_id = boot_id(&guest, &desktop).await;
        eprintln!("guest kernel: {}", guest.sh(&desktop, "uname -r").await);
        Self {
            guest,
            desktop,
            marker,
            boot_id,
        }
    }

    async fn assert_kept(&self, desktop: &Desktop) {
        for path in [HOME_MARKER, PROFILE_MARKER] {
            let found = self.guest.sh(desktop, &format!("cat \"{path}\"")).await;
            assert_eq!(found, self.marker, "{path}");
        }
        self.guest
            .sh(
                desktop,
                "test -s \"$HOME/.config/chromium-profile/Local State\"",
            )
            .await;
    }

    async fn assert_kept_after_cold_boot(&self) {
        let desktop = self.guest.ensure_desktop(&self.desktop.agent_id).await;
        assert_ne!(
            boot_id(&self.guest, &desktop).await,
            self.boot_id,
            "the guest did not boot again"
        );
        self.assert_kept(&desktop).await;
    }
}

#[tokio::test]
async fn markers_memory_and_clock_survive_hibernate_and_restore() {
    let m = Marked::new().await;
    m.guest.hibernate().await;
    tokio::time::sleep(HIBERNATED_FOR).await;
    m.guest.wake().await;

    let guest_now: i64 = m
        .guest
        .sh(&m.desktop, "date +%s")
        .await
        .parse()
        .expect("date prints seconds");
    let skew = SystemClock.now_secs() - guest_now;
    assert!(
        skew.abs() <= MAX_CLOCK_SKEW_S,
        "the guest clock is {skew} s behind after {HIBERNATED_FOR:?} hibernated"
    );
    assert_eq!(
        boot_id(&m.guest, &m.desktop).await,
        m.boot_id,
        "the guest cold-booted instead of restoring"
    );
    m.assert_kept(&m.desktop).await;
    assert_eq!(
        m.guest.vm_programs.events(),
        [] as [(String, serde_json::Value); 0]
    );
    m.guest.stop().await;
}

#[tokio::test]
async fn markers_survive_a_reset() {
    let m = Marked::new().await;
    m.guest.reset().await;
    m.assert_kept_after_cold_boot().await;
    m.guest.stop().await;
}

#[tokio::test]
async fn markers_survive_the_fallback_to_a_cold_boot() {
    let m = Marked::new().await;
    let layout = m.guest.hibernate().await;
    flip_last_byte(&layout.snapshot_vmstate());
    m.guest.wake().await;
    m.assert_kept_after_cold_boot().await;

    let events = m.guest.vm_programs.events();
    let reasons: Vec<_> = events
        .iter()
        .filter(|(kind, _)| kind == RESTORE_FELL_BACK_EVENT)
        .map(|(_, payload)| payload["reason"].as_str().unwrap_or_default())
        .collect();
    assert_eq!(reasons, ["snapshot_rejected"], "{events:?}");
    m.guest.stop().await;
}
