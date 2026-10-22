//! Environment-driven configuration and fixed policy constants.

use std::fmt;
use std::time::Duration;

use crate::driver::VmDriverKind;
use crate::presign::S3Config;

/// Env prefix for `COMPUTER_TLS_*` mTLS material.
pub const TLS_ENV_PREFIX: &str = "COMPUTER";
/// Workload path of the Platform API, allowed to call the lifecycle RPCs.
pub const PLATFORM_API_WORKLOAD: &str = "/platform-api";
/// Workload path of the Agent Runtime, allowed to call the lifecycle RPCs.
pub const AGENT_RUNTIME_WORKLOAD: &str = "/agent-runtime";
/// Workload path of the Agent Worker, allowed to call `ExecuteComputerAction` only.
pub const AGENT_WORKER_WORKLOAD: &str = "/agent-worker";
/// Seconds an ALLOW decision may be executed after it was made.
pub const DEFAULT_DECISION_TTL_SECS: i64 = 60;
/// Workloads allowed to call `Computer`; every other peer gets `PERMISSION_DENIED`.
pub const ALLOWED_CALLERS: [&str; 2] = [PLATFORM_API_WORKLOAD, AGENT_RUNTIME_WORKLOAD];

/// Idle time after which a RUNNING VM is paused (10 minutes).
pub const DEFAULT_PAUSE_AFTER_SECS: i64 = 600;
/// Idle time after which a PAUSED VM is hibernated (2 hours).
pub const DEFAULT_HIBERNATE_AFTER_SECS: i64 = 7_200;
/// Idle time after which a HIBERNATED VM is archived (30 days).
pub const DEFAULT_ARCHIVE_AFTER_SECS: i64 = 2_592_000;
/// Seconds between idle scans.
pub const DEFAULT_IDLE_SCAN_INTERVAL_SECS: u64 = 30;
/// Default server name expected in the VM daemon's certificate.
pub const DEFAULT_VM_DAEMON_TLS_DOMAIN: &str = "vm-daemon";
/// Seconds a VM claim lives without renewal before its holder counts as gone (5 minutes).
pub const DEFAULT_VM_CLAIM_TIMEOUT_SECS: i64 = 300;
/// Smallest accepted `VM_CLAIM_TIMEOUT_SECS`. A holder stops at least three seconds before its
/// claim expires (the lease margin: one second for whole-second deadlines plus two for clock
/// skew and timer lateness) and renews every third of the lease. In whole seconds the renewal
/// period must be longer than the margin, so a failed renewal is retried before the holder
/// stops: 12 / 3 = 4 s > 3 s, while 11 / 3 = 3 s is not.
pub const MIN_VM_CLAIM_TIMEOUT_SECS: i64 = 12;
/// Image new and reset VMs boot from.
pub const DEFAULT_IMAGE_VERSION: &str = "base-1";

/// Workload path prefix of a VM's own identity: `/vm/<vm_id>`.
pub const VM_WORKLOAD_PREFIX: &str = "/vm/";
/// Bucket that holds shared file bytes.
pub const DEFAULT_SHARED_BUCKET: &str = "magnet-shared";
/// Signing region of the shared bucket.
pub const DEFAULT_SHARED_REGION: &str = "us-east-1";
/// One user's total shared bytes when `SHARED_FILES_QUOTA_BYTES` is unset (5 GiB).
pub const DEFAULT_SHARED_QUOTA_BYTES: i64 = 5 * 1024 * 1024 * 1024;
/// Largest shared file (100 MiB), as in `packages/db/src/shared-files-core.ts`.
pub const MAX_SHARED_FILE_BYTES: i64 = 100 * 1024 * 1024;
/// One agent's total bytes under its own shared folder when `FILES_AGENT_QUOTA_BYTES` is unset
/// (100 MiB).
pub const DEFAULT_FILES_AGENT_QUOTA_BYTES: i64 = 100 * 1024 * 1024;

/// Estimated seconds to RUNNING when resuming from PAUSED.
pub const ETA_RESUME_SECS: i32 = 2;
/// Estimated seconds to RUNNING when restoring a HIBERNATED snapshot.
pub const ETA_RESTORE_SECS: i32 = 15;
/// Estimated seconds to RUNNING when starting from the image.
pub const ETA_COLD_SECS: i32 = 60;

/// A required environment variable is missing or malformed.
#[derive(Debug)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "missing or invalid environment variable {}", self.0)
    }
}

impl std::error::Error for ConfigError {}

/// Idle thresholds, measured from a VM's last activity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IdleTimers {
    /// RUNNING to PAUSED.
    pub pause_after: i64,
    /// PAUSED to HIBERNATED.
    pub hibernate_after: i64,
    /// HIBERNATED to ARCHIVED.
    pub archive_after: i64,
}

impl Default for IdleTimers {
    fn default() -> Self {
        Self {
            pause_after: DEFAULT_PAUSE_AFTER_SECS,
            hibernate_after: DEFAULT_HIBERNATE_AFTER_SECS,
            archive_after: DEFAULT_ARCHIVE_AFTER_SECS,
        }
    }
}

/// Service configuration.
#[derive(Debug, Clone)]
pub struct Config {
    /// Postgres connection string.
    pub database_url: String,
    /// Idle thresholds.
    pub idle: IdleTimers,
    /// Interval between idle scans.
    pub idle_scan_interval: Duration,
    /// Image VMs boot from.
    pub image_version: String,
    /// Hypervisor driver (`VM_DRIVER`, default `fake`).
    pub vm_driver: VmDriverKind,
    /// gRPC URL of a VM's daemon with `{vm_id}` standing for the VM id; `None` disables real
    /// desktops (the in-memory fake is used).
    pub vm_daemon_url_template: Option<String>,
    /// Server name the VM daemon's certificate must carry.
    pub vm_daemon_tls_domain: String,
    /// Object store for shared file bytes; `None` disables the shared-file RPCs.
    pub shared_s3: Option<S3Config>,
    /// Most bytes one user may keep in the shared folder.
    pub shared_quota_bytes: i64,
    /// Most bytes one agent may keep under `agents/<agent_id>/` (the `files@1` tool).
    pub files_agent_quota_bytes: i64,
    /// Seconds an ALLOW decision may be executed after it was made.
    pub decision_ttl_secs: i64,
    /// Seconds a VM claim lives without renewal (`VM_CLAIM_TIMEOUT_SECS`, at least
    /// [`MIN_VM_CLAIM_TIMEOUT_SECS`]); a driver call is abandoned after three of them.
    pub claim_timeout: i64,
}

impl Config {
    /// Reads the configuration from the environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    /// Reads the configuration through `get` (an environment lookup).
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        fn num<T: std::str::FromStr + PartialOrd + Default>(
            get: &impl Fn(&str) -> Option<String>,
            key: &str,
            default: T,
        ) -> Result<T, ConfigError> {
            match get(key) {
                None => Ok(default),
                Some(v) => v
                    .parse::<T>()
                    .ok()
                    .filter(|n| *n > T::default())
                    .ok_or_else(|| ConfigError(key.to_string())),
            }
        }
        let s3_keys = [
            "SHARED_FILES_S3_ENDPOINT",
            "SHARED_FILES_S3_ACCESS_KEY",
            "SHARED_FILES_S3_SECRET_KEY",
        ];
        let shared_s3 = match s3_keys.map(|k| get(k).filter(|v| !v.is_empty())) {
            [Some(endpoint), Some(access_key), Some(secret_key)] => Some(S3Config {
                endpoint,
                public_endpoint: get("SHARED_FILES_S3_PUBLIC_ENDPOINT").filter(|v| !v.is_empty()),
                bucket: get("SHARED_FILES_S3_BUCKET")
                    .unwrap_or_else(|| DEFAULT_SHARED_BUCKET.to_string()),
                region: get("SHARED_FILES_S3_REGION")
                    .unwrap_or_else(|| DEFAULT_SHARED_REGION.to_string()),
                access_key,
                secret_key,
            }),
            [None, None, None] => None,
            _ => {
                // All or none, as for platform-api.
                return Err(ConfigError("SHARED_FILES_S3_ENDPOINT".into()));
            }
        };
        Ok(Self {
            database_url: get("DATABASE_URL").ok_or_else(|| ConfigError("DATABASE_URL".into()))?,
            idle: IdleTimers {
                pause_after: num(&get, "IDLE_PAUSE_AFTER_SECS", DEFAULT_PAUSE_AFTER_SECS)?,
                hibernate_after: num(
                    &get,
                    "IDLE_HIBERNATE_AFTER_SECS",
                    DEFAULT_HIBERNATE_AFTER_SECS,
                )?,
                archive_after: num(&get, "IDLE_ARCHIVE_AFTER_SECS", DEFAULT_ARCHIVE_AFTER_SECS)?,
            },
            idle_scan_interval: Duration::from_secs(num(
                &get,
                "IDLE_SCAN_INTERVAL_SECS",
                DEFAULT_IDLE_SCAN_INTERVAL_SECS,
            )?),
            image_version: get("VM_IMAGE_VERSION")
                .unwrap_or_else(|| DEFAULT_IMAGE_VERSION.to_string()),
            vm_driver: match get("VM_DRIVER").filter(|v| !v.is_empty()) {
                None => VmDriverKind::Fake,
                Some(v) => {
                    VmDriverKind::parse(&v).ok_or_else(|| ConfigError("VM_DRIVER".into()))?
                }
            },
            vm_daemon_url_template: get("VM_DAEMON_URL_TEMPLATE").filter(|v| !v.is_empty()),
            vm_daemon_tls_domain: get("VM_DAEMON_TLS_DOMAIN")
                .unwrap_or_else(|| DEFAULT_VM_DAEMON_TLS_DOMAIN.to_string()),
            shared_s3,
            shared_quota_bytes: num(&get, "SHARED_FILES_QUOTA_BYTES", DEFAULT_SHARED_QUOTA_BYTES)?,
            files_agent_quota_bytes: num(
                &get,
                "FILES_AGENT_QUOTA_BYTES",
                DEFAULT_FILES_AGENT_QUOTA_BYTES,
            )?,
            decision_ttl_secs: num(
                &get,
                "COMPUTER_DECISION_TTL_SECS",
                DEFAULT_DECISION_TTL_SECS,
            )?,
            claim_timeout: Some(num(
                &get,
                "VM_CLAIM_TIMEOUT_SECS",
                DEFAULT_VM_CLAIM_TIMEOUT_SECS,
            )?)
            .filter(|t| *t >= MIN_VM_CLAIM_TIMEOUT_SECS)
            .ok_or_else(|| ConfigError("VM_CLAIM_TIMEOUT_SECS".into()))?,
        })
    }
}

#[cfg(test)]
mod tests {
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
    fn defaults_apply_when_optional_vars_are_unset() {
        let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
        assert_eq!(cfg.idle, IdleTimers::default());
        assert_eq!(cfg.idle.pause_after, 600);
        assert_eq!(cfg.idle.hibernate_after, 7_200);
        assert_eq!(cfg.image_version, DEFAULT_IMAGE_VERSION);
    }

    #[test]
    fn decision_ttl_defaults_to_a_minute_and_is_configurable() {
        let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
        assert_eq!(cfg.decision_ttl_secs, 60);
        let cfg = parse(&[
            ("DATABASE_URL", "postgres://x"),
            ("COMPUTER_DECISION_TTL_SECS", "5"),
        ])
        .unwrap();
        assert_eq!(cfg.decision_ttl_secs, 5);
        let err = parse(&[
            ("DATABASE_URL", "postgres://x"),
            ("COMPUTER_DECISION_TTL_SECS", "0"),
        ])
        .unwrap_err();
        assert_eq!(err.0, "COMPUTER_DECISION_TTL_SECS");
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
    fn vm_driver_defaults_to_the_fake_and_rejects_unknown_values() {
        let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
        assert_eq!(cfg.vm_driver, VmDriverKind::Fake);
        let cfg = parse(&[("DATABASE_URL", "postgres://x"), ("VM_DRIVER", "")]).unwrap();
        assert_eq!(cfg.vm_driver, VmDriverKind::Fake);
        let cfg = parse(&[
            ("DATABASE_URL", "postgres://x"),
            ("VM_DRIVER", "firecracker"),
        ])
        .unwrap();
        assert_eq!(cfg.vm_driver, VmDriverKind::Firecracker);
        let err = parse(&[("DATABASE_URL", "postgres://x"), ("VM_DRIVER", "kata")]).unwrap_err();
        assert_eq!(err.0, "VM_DRIVER");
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
}
