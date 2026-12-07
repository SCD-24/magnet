use std::collections::HashMap;

use super::*;

fn parse(pairs: &[(&str, &str)]) -> Result<Config, ConfigError> {
    let vars: HashMap<String, String> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect();
    Config::from_lookup(|k| vars.get(k).cloned())
}

#[test]
fn vm_daemon_settings_are_optional_with_a_default_tls_domain() {
    let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(cfg.vm_daemon_url_template, None);
    assert_eq!(cfg.vm_daemon_tls_domain, DEFAULT_VM_DAEMON_TLS_DOMAIN);
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("VM_DAEMON_URL_TEMPLATE", "https://{vm_id}.vm:4231"),
    ])
    .unwrap();
    assert_eq!(
        cfg.vm_daemon_url_template.as_deref(),
        Some("https://{vm_id}.vm:4231")
    );
}

#[test]
fn shared_object_store_is_all_or_none() {
    let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(cfg.shared_s3, None);
    assert_eq!(cfg.shared_quota_bytes, DEFAULT_SHARED_QUOTA_BYTES);
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("SHARED_FILES_S3_ENDPOINT", "http://minio:9000"),
        ("SHARED_FILES_S3_ACCESS_KEY", "ak"),
        ("SHARED_FILES_S3_SECRET_KEY", "sk"),
        ("SHARED_FILES_QUOTA_BYTES", "1000"),
    ])
    .unwrap();
    let s3 = cfg.shared_s3.unwrap();
    assert_eq!(s3.bucket, DEFAULT_SHARED_BUCKET);
    assert_eq!(s3.region, DEFAULT_SHARED_REGION);
    assert_eq!(s3.public_endpoint, None);
    assert_eq!(cfg.shared_quota_bytes, 1000);
    let bucket_of = |bucket: &str| {
        parse(&[
            ("DATABASE_URL", "postgres://x"),
            ("SHARED_FILES_S3_ENDPOINT", "http://minio:9000"),
            ("SHARED_FILES_S3_ACCESS_KEY", "ak"),
            ("SHARED_FILES_S3_SECRET_KEY", "sk"),
            ("SHARED_FILES_S3_BUCKET", bucket),
        ])
        .unwrap()
        .shared_s3
        .unwrap()
        .bucket
    };
    assert_eq!(bucket_of(""), DEFAULT_SHARED_BUCKET);
    assert_eq!(bucket_of("team-files"), "team-files");
    let err = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("SHARED_FILES_S3_ENDPOINT", "http://minio:9000"),
    ])
    .unwrap_err();
    assert_eq!(err.0, "SHARED_FILES_S3_ENDPOINT");
}

#[test]
fn the_agent_folder_quota_defaults_to_100_mib_and_is_configurable() {
    let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(cfg.files_agent_quota_bytes, 100 * 1024 * 1024);
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("FILES_AGENT_QUOTA_BYTES", "1000"),
    ])
    .unwrap();
    assert_eq!(cfg.files_agent_quota_bytes, 1000);
    assert!(parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("FILES_AGENT_QUOTA_BYTES", "0"),
    ])
    .is_err());
}

#[test]
fn the_sync_write_scope_defaults_to_enforce_and_takes_off_or_enforce() {
    let scope_of = |v: &str| {
        parse(&[
            ("DATABASE_URL", "postgres://x"),
            ("SHARED_SYNC_WRITE_SCOPE", v),
        ])
        .map(|c| c.shared_sync_write_scope)
    };
    let unset = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(unset.shared_sync_write_scope, SyncWriteScope::Enforce);
    assert_eq!(scope_of("").unwrap(), SyncWriteScope::Enforce);
    assert_eq!(scope_of("off").unwrap(), SyncWriteScope::Off);
    assert_eq!(scope_of("enforce").unwrap(), SyncWriteScope::Enforce);
    for bad in ["on", "Enforce", "true"] {
        assert_eq!(scope_of(bad).unwrap_err().0, "SHARED_SYNC_WRITE_SCOPE");
    }
}

#[test]
fn the_release_sweep_defaults_to_off_and_takes_off_log_or_delete() {
    let mode_of = |v: &str| {
        parse(&[
            ("DATABASE_URL", "postgres://x"),
            ("SHARED_RELEASE_SWEEP", v),
        ])
        .map(|c| c.shared_release_sweep)
    };
    let unset = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(unset.shared_release_sweep, ReleaseSweepMode::Off);
    assert_eq!(mode_of("").unwrap(), ReleaseSweepMode::Off);
    assert_eq!(mode_of("off").unwrap(), ReleaseSweepMode::Off);
    assert_eq!(mode_of("log").unwrap(), ReleaseSweepMode::Log);
    assert_eq!(mode_of("delete").unwrap(), ReleaseSweepMode::Delete);
    for bad in ["on", "true", "Delete", "enforce"] {
        assert_eq!(mode_of(bad).unwrap_err().0, "SHARED_RELEASE_SWEEP");
    }
}

#[test]
fn defaults_apply_when_optional_vars_are_unset() {
    let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(cfg.idle, IdleTimers::default());
    assert_eq!(cfg.idle.pause_after, 600);
    assert_eq!(cfg.idle.hibernate_after, 7_200);
    assert_eq!(cfg.image_version, DEFAULT_IMAGE_VERSION);
}

#[test]
fn claim_timeout_defaults_to_five_minutes_and_is_configurable_from_twelve_seconds() {
    let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(cfg.claim_timeout, 300);
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("VM_CLAIM_TIMEOUT_SECS", "30"),
    ])
    .unwrap();
    assert_eq!(cfg.claim_timeout, 30);
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("VM_CLAIM_TIMEOUT_SECS", "12"),
    ])
    .unwrap();
    assert_eq!(cfg.claim_timeout, 12);
    for short in ["0", "1", "2", "3", "11"] {
        let err = parse(&[
            ("DATABASE_URL", "postgres://x"),
            ("VM_CLAIM_TIMEOUT_SECS", short),
        ])
        .unwrap_err();
        assert_eq!(err.0, "VM_CLAIM_TIMEOUT_SECS");
    }
}

#[test]
fn ready_timeout_defaults_to_90_seconds_under_the_claim_timeout() {
    let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(cfg.vm_ready_timeout, Duration::from_secs(90));
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("VM_CLAIM_TIMEOUT_SECS", "30"),
    ])
    .unwrap();
    assert_eq!(cfg.vm_ready_timeout, Duration::from_secs(29));
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("VM_READY_TIMEOUT_SECS", "20"),
    ])
    .unwrap();
    assert_eq!(cfg.vm_ready_timeout, Duration::from_secs(20));
    for bad in ["30", "31", "0", "-1", "soon"] {
        let err = parse(&[
            ("DATABASE_URL", "postgres://x"),
            ("VM_CLAIM_TIMEOUT_SECS", "30"),
            ("VM_READY_TIMEOUT_SECS", bad),
        ])
        .unwrap_err();
        assert_eq!(err.0, "VM_READY_TIMEOUT_SECS", "{bad}");
    }
}

#[test]
fn shutdown_hibernate_deadline_defaults_to_two_minutes_and_zero_turns_it_off() {
    let key = "SHUTDOWN_HIBERNATE_DEADLINE_SECS";
    let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(cfg.shutdown_hibernate_deadline, Duration::from_secs(120));
    for (set, secs) in [("30", 30), ("0", 0)] {
        let cfg = parse(&[("DATABASE_URL", "postgres://x"), (key, set)]).unwrap();
        assert_eq!(cfg.shutdown_hibernate_deadline, Duration::from_secs(secs));
    }
    for bad in ["-1", "soon", "", "1.5"] {
        let err = parse(&[("DATABASE_URL", "postgres://x"), (key, bad)]).unwrap_err();
        assert_eq!(err.0, key, "{bad}");
    }
}

#[test]
fn vm_driver_defaults_to_the_fake_and_rejects_unknown_values() {
    let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(cfg.vm_driver, DriverConfig::Fake);
    let cfg = parse(&[("DATABASE_URL", "postgres://x"), ("VM_DRIVER", "")]).unwrap();
    assert_eq!(cfg.vm_driver, DriverConfig::Fake);
    let cfg = parse(&[("DATABASE_URL", "postgres://x"), ("VM_DRIVER", "fake")]).unwrap();
    assert_eq!(cfg.vm_driver, DriverConfig::Fake);
    for bad in ["kata", "cloud-hypervisor", "Firecracker"] {
        let err = parse(&[("DATABASE_URL", "postgres://x"), ("VM_DRIVER", bad)]).unwrap_err();
        assert_eq!(err.0, "VM_DRIVER");
    }
}

#[test]
fn the_fake_ignores_firecracker_vars() {
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("FIRECRACKER_VCPUS", "not-a-number"),
    ])
    .unwrap();
    assert_eq!(cfg.vm_driver, DriverConfig::Fake);
}

const FIRECRACKER_VARS: [(&str, &str); 9] = [
    ("DATABASE_URL", "postgres://x"),
    ("VM_DRIVER", "firecracker"),
    ("FIRECRACKER_BIN", "/usr/bin/firecracker"),
    ("FIRECRACKER_STATE_DIR", "/var/lib/fc"),
    ("FIRECRACKER_IMAGE_DIR", "/var/lib/fc-images"),
    ("FIRECRACKER_NETWORK", "false"),
    ("VM_ISSUER_CA_CERT", "/etc/issuer/ca.pem"),
    ("VM_ISSUER_CA_KEY", "/etc/issuer/ca.key"),
    ("COMPUTER_TLS_BUNDLE", "/etc/tls/bundle.pem"),
];

#[test]
fn firecracker_requires_its_vars() {
    let mut vars = FIRECRACKER_VARS.to_vec();
    vars.push(("FIRECRACKER_ARCHIVE_DIR", "/var/lib/fc-archive"));
    let cfg = parse(&vars).unwrap();
    let DriverConfig::Firecracker(fc) = cfg.vm_driver else {
        panic!("expected the firecracker driver");
    };
    assert_eq!(
        fc.archive_dir,
        std::path::PathBuf::from("/var/lib/fc-archive")
    );
    let err = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("VM_DRIVER", "firecracker"),
    ])
    .unwrap_err();
    assert!(err.0.starts_with("FIRECRACKER_"), "{}", err.0);
}

/// A grow fits the boot's lease deadline with the daemon's wait and the other steps after it, so
/// it stops itself first, failing as a grow, before the lease would drop it.
#[test]
fn the_grow_budget_fits_the_configured_claim_timeout() {
    let grow_timeout = |claim: &'static str| {
        let mut vars = FIRECRACKER_VARS.to_vec();
        vars.push(("FIRECRACKER_ARCHIVE_DIR", "/var/lib/fc-archive"));
        vars.push(("VM_CLAIM_TIMEOUT_SECS", claim));
        let cfg = parse(&vars).unwrap();
        let DriverConfig::Firecracker(fc) = cfg.vm_driver else {
            panic!("expected the firecracker driver");
        };
        (fc.grow_timeout(), cfg.vm_ready_timeout)
    };
    let (default, _) = grow_timeout("300");
    assert_eq!(
        default,
        Duration::from_secs(240),
        "the cap at the default lease"
    );
    let (grow, ready) = grow_timeout("60");
    let deadline = Duration::from_mins(3);
    let reserve = Duration::from_secs(30);
    assert_eq!(Some(grow), deadline.checked_sub(ready + reserve));
    let (tiny, _) = grow_timeout("12");
    assert_eq!(tiny, Duration::ZERO, "no room: a grow fails at once");
}

#[test]
fn a_firecracker_validation_error_names_its_key() {
    let mut vars = FIRECRACKER_VARS.to_vec();
    vars.push(("FIRECRACKER_ARCHIVE_DIR", "/var/lib/fc-archive"));
    vars.push(("FIRECRACKER_VCPUS", "0"));
    assert_eq!(parse(&vars).unwrap_err().0, "FIRECRACKER_VCPUS");
}

#[test]
fn timers_are_configurable() {
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("IDLE_PAUSE_AFTER_SECS", "5"),
        ("IDLE_HIBERNATE_AFTER_SECS", "60"),
        ("IDLE_ARCHIVE_AFTER_SECS", "900"),
        ("IDLE_SCAN_INTERVAL_SECS", "1"),
    ])
    .unwrap();
    assert_eq!(cfg.idle.pause_after, 5);
    assert_eq!(cfg.idle.hibernate_after, 60);
    assert_eq!(cfg.idle.archive_after, 900);
    assert_eq!(cfg.idle_scan_interval, Duration::from_secs(1));
}

#[test]
fn missing_or_malformed_values_are_errors() {
    assert_eq!(parse(&[]).unwrap_err().0, "DATABASE_URL");
    for bad in ["soon", "0", "-3"] {
        let err = parse(&[("DATABASE_URL", "x"), ("IDLE_PAUSE_AFTER_SECS", bad)]).unwrap_err();
        assert_eq!(err.0, "IDLE_PAUSE_AFTER_SECS");
    }
}

#[test]
fn keep_awake_limits_default_and_follow_the_environment() {
    let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    let defaults = KeepAwakeLimits {
        min_minutes: 10,
        max_minutes: 1_440,
        grace_secs: 900,
        run_job_max_minutes: 120,
        auto_renew_max: 0,
        auto_renew_total_minutes: 1_440,
    };
    assert_eq!(cfg.keep_awake, defaults);
    assert_eq!(cfg.keep_awake, KeepAwakeLimits::default());
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("PROGRAM_KEEP_AWAKE_MIN_MINUTES", "5"),
        ("PROGRAM_KEEP_AWAKE_MAX_MINUTES", "60"),
        ("PROGRAM_KEEP_AWAKE_GRACE_SECS", "120"),
        ("RUN_JOB_MAX_MINUTES", "45"),
        ("PROGRAM_KEEP_AWAKE_AUTO_RENEW_MAX", "3"),
        ("PROGRAM_KEEP_AWAKE_AUTO_RENEW_TOTAL_MINUTES", "90"),
    ])
    .unwrap();
    let set = KeepAwakeLimits {
        min_minutes: 5,
        max_minutes: 60,
        grace_secs: 120,
        run_job_max_minutes: 45,
        auto_renew_max: 3,
        auto_renew_total_minutes: 90,
    };
    assert_eq!(cfg.keep_awake, set);
    let equal = [
        ("DATABASE_URL", "postgres://x"),
        ("PROGRAM_KEEP_AWAKE_MIN_MINUTES", "30"),
        ("PROGRAM_KEEP_AWAKE_MAX_MINUTES", "30"),
    ];
    assert_eq!(parse(&equal).unwrap().keep_awake.max_minutes, 30);
    for value in ["0", "121"] {
        let job = [
            ("DATABASE_URL", "postgres://x"),
            ("RUN_JOB_MAX_MINUTES", value),
        ];
        assert_eq!(parse(&job).unwrap_err().0, "RUN_JOB_MAX_MINUTES", "{value}");
    }
}

#[test]
fn bad_keep_awake_limits_are_refused() {
    let min = "PROGRAM_KEEP_AWAKE_MIN_MINUTES";
    let max = "PROGRAM_KEEP_AWAKE_MAX_MINUTES";
    let grace = "PROGRAM_KEEP_AWAKE_GRACE_SECS";
    let renew = "PROGRAM_KEEP_AWAKE_AUTO_RENEW_MAX";
    let total = "PROGRAM_KEEP_AWAKE_AUTO_RENEW_TOTAL_MINUTES";
    for (key, value) in [
        (min, "0"),
        (min, "-1"),
        (min, "ten"),
        (max, "0"),
        (max, "1.5"),
        (max, "10081"),
        (grace, "0"),
        (grace, ""),
        (renew, "-1"),
        (renew, "11"),
        (renew, "x"),
        (renew, ""),
        (total, "0"),
        (total, "100801"),
        (total, "x"),
        (total, ""),
    ] {
        let err = parse(&[("DATABASE_URL", "postgres://x"), (key, value)]).unwrap_err();
        assert_eq!(err.0, key, "{key}={value}");
    }
    let err = parse(&[("DATABASE_URL", "postgres://x"), (min, "61"), (max, "60")]).unwrap_err();
    assert_eq!(err.0, min, "min above max");
    let err = parse(&[("DATABASE_URL", "postgres://x"), (min, "1441")]).unwrap_err();
    assert_eq!(err.0, min, "min above the default max");
}

#[test]
fn wake_limits_default_to_the_documented_caps() {
    let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(cfg.wake, WakeLimits::default());
    assert_eq!(cfg.wake.user_pending, 30);
    assert_eq!(cfg.wake.agent_pending, 5);
    assert_eq!(cfg.wake.agent_daily, 48);
    assert_eq!(
        cfg.wake.default_timeout_minutes,
        DEFAULT_WAKE_TIMEOUT_MINUTES
    );
    assert_eq!(cfg.wake.max_timeout_minutes, MAX_WAKE_TIMEOUT_MINUTES);
    assert_eq!(cfg.wake.window_secs, WAKE_DAILY_WINDOW_SECS);
}

#[test]
fn wake_limits_follow_the_environment() {
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("WAKE_MAX_PENDING_PER_USER", "100"),
        ("WAKE_MAX_PENDING_PER_AGENT", "8"),
        ("WAKE_MAX_PER_AGENT_PER_DAY", "200"),
    ])
    .unwrap();
    let set = WakeLimits {
        user_pending: 100,
        agent_pending: 8,
        agent_daily: 200,
        ..WakeLimits::default()
    };
    assert_eq!(cfg.wake, set);
    // One variable alone leaves the others at their defaults.
    let one = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("WAKE_MAX_PENDING_PER_AGENT", "2"),
    ])
    .unwrap();
    let expected = WakeLimits {
        agent_pending: 2,
        ..WakeLimits::default()
    };
    assert_eq!(one.wake, expected);
}

#[test]
fn an_invalid_wake_limit_falls_back_to_its_default_without_failing_startup() {
    let keys = [
        "WAKE_MAX_PENDING_PER_USER",
        "WAKE_MAX_PENDING_PER_AGENT",
        "WAKE_MAX_PER_AGENT_PER_DAY",
    ];
    for bad in ["", " ", "0", "-3", "many", "1.5", "99999999999999999999"] {
        for key in keys {
            let cfg = parse(&[("DATABASE_URL", "postgres://x"), (key, bad)])
                .unwrap_or_else(|e| panic!("{key}={bad:?} must not fail startup: {e}"));
            assert_eq!(cfg.wake, WakeLimits::default(), "{key}={bad:?}");
        }
    }
    // A bad value does not spoil a good one next to it.
    let cfg = parse(&[
        ("DATABASE_URL", "postgres://x"),
        ("WAKE_MAX_PENDING_PER_USER", "0"),
        ("WAKE_MAX_PENDING_PER_AGENT", "7"),
    ])
    .unwrap();
    let expected = WakeLimits {
        agent_pending: 7,
        ..WakeLimits::default()
    };
    assert_eq!(cfg.wake, expected);
}

#[test]
fn a_held_wake_is_flagged_stale_after_six_hours_by_default() {
    let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
    assert_eq!(cfg.wake.max_hold_secs, 6 * 3_600);
    assert_eq!(cfg.wake.max_hold_secs, MAX_WAKE_HOLD_SECS);
}
