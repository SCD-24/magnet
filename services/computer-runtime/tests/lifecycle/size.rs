//! The size of an isolated VM: stored within the deployment's caps, used at cold boots only, never
//! for a shared VM, and a size that cannot boot is not retried in a loop.

#![allow(clippy::result_large_err)]

use computer_runtime::driver::Observe;
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::settings::{Change, SettingsStore};
use computer_runtime::size::{BootSize, SizeFailure, SizeLimits, SizeRequest, VmSize};
use tonic::Code;

use crate::common::{isolated, shared, Fixture, AGENT, USER};

const DEFAULT: VmSize = SizeLimits::UNCONFIGURED.default;
const BIG: SizeRequest = SizeRequest {
    vcpus: Some(4),
    mem_mib: Some(8192),
    workspace_gib: Some(20),
};

fn asked(size: SizeRequest) -> BootSize {
    BootSize {
        vcpus: size.vcpus,
        mem_mib: size.mem_mib,
        workspace_gib: size.workspace_gib,
        grow_best_effort: false,
    }
}

async fn save(f: &Fixture, isolated: bool, size: SizeRequest) -> Result<(), tonic::Status> {
    let version = f.lifecycle.settings(USER, AGENT).await.unwrap().version;
    let change = Change {
        isolated,
        expected_version: version,
        size,
        ..Change::default()
    };
    f.lifecycle
        .update_settings(USER, AGENT, &change)
        .await
        .map(|_| ())
}

async fn big_vm(f: &Fixture) {
    save(f, true, BIG).await.unwrap();
}

#[tokio::test]
async fn an_isolated_vm_boots_at_its_stored_size_and_records_it() {
    let f = Fixture::new();
    big_vm(&f).await;
    let row = f
        .lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    assert_eq!(f.driver.boots(), [Some(asked(BIG))]);
    assert_eq!(
        row.booted,
        Some(VmSize {
            vcpus: 4,
            mem_mib: 8192,
            workspace_gib: 20
        })
    );
    assert_eq!(row.state, VmState::Running);
}

#[tokio::test]
async fn an_isolated_vm_with_nothing_stored_boots_at_the_defaults() {
    let f = Fixture::new();
    save(&f, true, SizeRequest::default()).await.unwrap();
    let row = f
        .lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    assert_eq!(f.driver.boots(), [Some(BootSize::default())]);
    assert_eq!(row.booted, Some(DEFAULT));
}

#[tokio::test]
async fn a_shared_vm_always_uses_the_defaults_whatever_is_stored() {
    let f = Fixture::new();
    save(&f, false, BIG).await.unwrap();
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(f.driver.boots(), [None, None]);
    assert_eq!(row.booted, None);
}

#[tokio::test]
async fn sizes_outside_the_limits_are_refused_and_nothing_is_saved() {
    let f = Fixture::new();
    let cases = [
        (
            SizeRequest {
                vcpus: Some(9),
                ..SizeRequest::default()
            },
            "size_above_cap",
        ),
        (
            SizeRequest {
                vcpus: Some(1),
                ..SizeRequest::default()
            },
            "size_below_default",
        ),
    ];
    for (size, message) in cases {
        let refused = save(&f, true, size).await.unwrap_err();
        assert_eq!(
            (refused.code(), refused.message()),
            (Code::InvalidArgument, message)
        );
    }
    let settings = f.lifecycle.settings(USER, AGENT).await.unwrap();
    assert_eq!(settings.version, 0, "nothing saved");

    big_vm(&f).await;
    let smaller = SizeRequest {
        workspace_gib: Some(19),
        ..BIG
    };
    let refused = save(&f, true, smaller).await.unwrap_err();
    assert_eq!(
        (refused.code(), refused.message()),
        (Code::InvalidArgument, "workspace_cannot_shrink")
    );
}

#[tokio::test]
async fn a_stale_version_with_a_size_is_a_conflict_before_any_size_check() {
    let f = Fixture::new();
    big_vm(&f).await;
    let change = Change {
        isolated: true,
        expected_version: 0,
        size: SizeRequest {
            workspace_gib: Some(11),
            ..BIG
        },
        ..Change::default()
    };
    let refused = f
        .lifecycle
        .update_settings(USER, AGENT, &change)
        .await
        .unwrap_err();
    assert_eq!(refused.code(), Code::Aborted);
}

#[tokio::test]
async fn saving_a_size_never_touches_a_running_vm() {
    let f = Fixture::new();
    save(&f, true, SizeRequest::default()).await.unwrap();
    f.lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    big_vm(&f).await;
    f.lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    assert_eq!(
        f.driver.boots().len(),
        1,
        "no cold boot from a settings change"
    );
    assert_eq!(f.driver.count("reset"), 0);
}

#[tokio::test]
async fn a_new_size_applies_at_the_next_cold_boot_read_fresh() {
    let f = Fixture::new();
    save(&f, true, SizeRequest::default()).await.unwrap();
    f.lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    big_vm(&f).await;
    let row = f.lifecycle.reset(&isolated(USER, AGENT)).await.unwrap();
    assert_eq!(f.driver.boots()[1], Some(asked(BIG)));
    assert_eq!(row.booted.map(|b| b.mem_mib), Some(8192));
}

#[tokio::test]
async fn a_restore_from_a_snapshot_keeps_its_old_size() {
    let f = Fixture::strict();
    save(&f, true, SizeRequest::default()).await.unwrap();
    let key = isolated(USER, AGENT);
    f.lifecycle.ensure_running(&key).await.unwrap();
    f.lifecycle.sleep(&key).await.unwrap();
    f.lifecycle.sleep(&key).await.unwrap();
    big_vm(&f).await;

    let row = f.lifecycle.ensure_running(&key).await.unwrap();

    assert_eq!(f.driver.count("restore"), 1);
    assert_eq!(f.driver.boots().len(), 1, "a restore is no cold boot");
    assert_eq!(row.booted, Some(DEFAULT));
}

#[tokio::test]
async fn a_restore_that_cold_boots_uses_and_records_the_stored_size() {
    let f = Fixture::strict();
    save(&f, true, SizeRequest::default()).await.unwrap();
    let key = isolated(USER, AGENT);
    let vm = f.lifecycle.ensure_running(&key).await.unwrap();
    f.lifecycle.sleep(&key).await.unwrap();
    f.lifecycle.sleep(&key).await.unwrap();
    big_vm(&f).await;
    f.driver.set_renewal_due(&vm.id);

    let row = f.lifecycle.ensure_running(&key).await.unwrap();

    assert_eq!(f.driver.boots()[1], Some(asked(BIG)));
    assert_eq!(row.booted.map(|b| b.vcpus), Some(4));
}

#[tokio::test]
async fn an_archived_vm_restored_from_its_snapshot_keeps_its_old_size() {
    let f = Fixture::strict();
    save(&f, true, SizeRequest::default()).await.unwrap();
    let key = isolated(USER, AGENT);
    f.lifecycle.ensure_running(&key).await.unwrap();
    f.lifecycle.sleep(&key).await.unwrap();
    let paused = f.lifecycle.status(&key).await.unwrap();
    let hibernated = f
        .lifecycle
        .advance(&paused, Transition::Hibernate)
        .await
        .unwrap();
    f.lifecycle
        .advance(&hibernated, Transition::Archive)
        .await
        .unwrap();
    big_vm(&f).await;

    let row = f.lifecycle.ensure_running(&key).await.unwrap();

    assert_eq!(f.driver.count("restore_archived"), 1);
    assert_eq!(f.driver.boots().len(), 1);
    assert_eq!(row.booted, Some(DEFAULT));
}

/// The naive retry boots at 8192 MiB on every `ensure_running` of the FAILED VM. This asks that the
/// second boot falls back, comes up, and that the workspace is still asked for.
#[tokio::test]
async fn a_boot_that_fails_at_a_size_is_not_retried_at_that_size() {
    let f = Fixture::new();
    big_vm(&f).await;
    f.driver.set_max_boot_mem_mib(Some(4096));
    let key = isolated(USER, AGENT);

    f.lifecycle.ensure_running(&key).await.unwrap_err();
    let settings = f.lifecycle.settings(USER, AGENT).await.unwrap();
    assert_eq!(
        settings.size_failure,
        Some(SizeFailure::HostMemoryInsufficient)
    );
    assert_eq!(settings.version, 1, "not a user's save");
    assert_eq!(
        f.lifecycle.status(&key).await.unwrap().state,
        VmState::Failed
    );

    let row = f.lifecycle.ensure_running(&key).await.unwrap();

    assert_eq!(row.state, VmState::Running, "the VM comes back");
    let fallback = BootSize {
        vcpus: None,
        mem_mib: None,
        workspace_gib: Some(20),
        grow_best_effort: true,
    };
    assert_eq!(f.driver.boots(), [Some(asked(BIG)), Some(fallback)]);
    assert_eq!(
        row.booted,
        Some(VmSize {
            workspace_gib: 20,
            ..DEFAULT
        }),
        "booted at the defaults, with the workspace still grown"
    );
    let volume = f.driver.observe(&row.spec()).await.unwrap().volume_id;
    assert!(volume.is_some());

    // Still not at the failed size, however often it boots, until the user acts.
    f.lifecycle.reset(&key).await.unwrap();
    assert_eq!(f.driver.boots()[2].unwrap().mem_mib, Some(DEFAULT.mem_mib));
}

#[tokio::test]
async fn the_fallback_is_the_last_booted_size_when_there_is_one() {
    let f = Fixture::new();
    let medium = SizeRequest {
        vcpus: Some(3),
        mem_mib: Some(3072),
        workspace_gib: None,
    };
    save(&f, true, medium).await.unwrap();
    let key = isolated(USER, AGENT);
    f.lifecycle.ensure_running(&key).await.unwrap();

    big_vm(&f).await;
    f.driver.set_max_boot_mem_mib(Some(4096));
    f.lifecycle.reset(&key).await.unwrap_err();
    f.lifecycle.ensure_running(&key).await.unwrap();

    let last = f.driver.boots().pop().unwrap().unwrap();
    assert_eq!((last.vcpus, last.mem_mib), (Some(3), Some(3072)));
}

#[tokio::test]
async fn saving_a_new_size_clears_the_failure_and_tries_it() {
    let f = Fixture::new();
    big_vm(&f).await;
    f.driver.set_max_boot_mem_mib(Some(4096));
    let key = isolated(USER, AGENT);
    f.lifecycle.ensure_running(&key).await.unwrap_err();
    f.lifecycle.ensure_running(&key).await.unwrap();

    // A save of the same size is no new size: the failure stands.
    big_vm(&f).await;
    let same = f.lifecycle.settings(USER, AGENT).await.unwrap();
    assert_eq!(same.size_failure, Some(SizeFailure::HostMemoryInsufficient));

    let lower = SizeRequest {
        mem_mib: Some(4096),
        ..BIG
    };
    save(&f, true, lower).await.unwrap();
    let saved = f.lifecycle.settings(USER, AGENT).await.unwrap();
    assert_eq!(saved.size_failure, None);
    f.lifecycle.reset(&key).await.unwrap();
    assert_eq!(f.driver.boots().pop().unwrap(), Some(asked(lower)));
}

#[tokio::test]
async fn a_failure_with_nothing_stored_or_unrelated_to_the_size_records_nothing() {
    let f = Fixture::new();
    save(&f, true, SizeRequest::default()).await.unwrap();
    f.driver.fail_on("start");
    let key = isolated(USER, AGENT);
    f.lifecycle.ensure_running(&key).await.unwrap_err();
    let settings = f.lifecycle.settings(USER, AGENT).await.unwrap();
    assert_eq!(settings.size_failure, None, "nothing was asked for");

    let g = Fixture::new();
    big_vm(&g).await;
    let key = isolated(USER, AGENT);
    g.lifecycle.ensure_running(&key).await.unwrap();
    g.driver.fail_cold_tier_on("reset");
    g.lifecycle.reset(&key).await.unwrap_err();
    let settings = g.lifecycle.settings(USER, AGENT).await.unwrap();
    assert_eq!(
        settings.size_failure, None,
        "a down cold tier says nothing of the size"
    );
}

/// A value above a cap lowered since it was saved is not booted and not clamped: the boot falls
/// back, and the reason says why.
#[tokio::test]
async fn a_stored_value_above_a_lowered_cap_boots_the_fallback_and_says_why() {
    let f = Fixture::new();
    let over = SizeRequest {
        vcpus: Some(9),
        ..SizeRequest::default()
    };
    let stored = Change {
        isolated: true,
        size: over,
        ..Change::default()
    };
    f.store
        .save(USER, AGENT, &stored, 0)
        .await
        .unwrap()
        .unwrap();

    f.lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();

    let last = f.driver.boots().pop().unwrap().unwrap();
    assert_eq!(last.vcpus, None);
    let settings = f.lifecycle.settings(USER, AGENT).await.unwrap();
    assert_eq!(settings.size_failure, Some(SizeFailure::AboveCap));
}

#[tokio::test]
async fn clearing_a_size_never_shrinks_the_volume() {
    let f = Fixture::new();
    big_vm(&f).await;
    let key = isolated(USER, AGENT);
    f.lifecycle.ensure_running(&key).await.unwrap();

    save(&f, true, SizeRequest::default()).await.unwrap();
    let row = f.lifecycle.reset(&key).await.unwrap();

    assert_eq!(
        row.booted,
        Some(VmSize {
            workspace_gib: 20,
            ..DEFAULT
        })
    );
}
