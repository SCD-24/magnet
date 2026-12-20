use std::fmt;
use std::time::Duration;

use crate::driver::firecracker::config::FirecrackerConfig;
use crate::driver::firecracker::grow::grow_budget;
use crate::lifecycle::DEADLINE_LEASES;
use crate::presign::S3Config;
use crate::shared::{ReleaseSweepMode, SyncWriteScope};

mod keep_awake;
mod wake;

pub use keep_awake::{
    KeepAwakeLimits, DEFAULT_KEEP_AWAKE_AUTO_RENEW_MAX,
    DEFAULT_KEEP_AWAKE_AUTO_RENEW_TOTAL_MINUTES, DEFAULT_KEEP_AWAKE_GRACE_SECS,
    DEFAULT_KEEP_AWAKE_MAX_MINUTES, DEFAULT_KEEP_AWAKE_MIN_MINUTES,
    KEEP_AWAKE_AUTO_RENEW_MAX_CEILING,
};
pub use wake::{
    WakeLimits, DEFAULT_WAKE_TIMEOUT_MINUTES, MAX_PENDING_WAKES_PER_AGENT,
    MAX_PENDING_WAKES_PER_USER, MAX_WAKE_HOLD_SECS, MAX_WAKE_TIMEOUT_MINUTES,
};

pub const TLS_ENV_PREFIX: &str = "COMPUTER";
pub const PLATFORM_API_WORKLOAD: &str = "/platform-api";
pub const AGENT_RUNTIME_WORKLOAD: &str = "/agent-runtime";
pub const AGENT_WORKER_WORKLOAD: &str = "/agent-worker";
pub const ALLOWED_CALLERS: [&str; 2] = [PLATFORM_API_WORKLOAD, AGENT_RUNTIME_WORKLOAD];

pub const DEFAULT_PAUSE_AFTER_SECS: i64 = 600;
pub const DEFAULT_HIBERNATE_AFTER_SECS: i64 = 7_200;
pub const DEFAULT_ARCHIVE_AFTER_SECS: i64 = 2_592_000;
pub const DEFAULT_IDLE_SCAN_INTERVAL_SECS: u64 = 30;
pub const DEFAULT_VM_DAEMON_TLS_DOMAIN: &str = "vm-daemon";
pub const DEFAULT_VM_CLAIM_TIMEOUT_SECS: i64 = 300;
pub const MIN_VM_CLAIM_TIMEOUT_SECS: i64 = 12;
pub const DEFAULT_VM_READY_TIMEOUT_SECS: i64 = 90;
pub const DEFAULT_IMAGE_VERSION: &str = "base-1";
pub const DEFAULT_SHUTDOWN_HIBERNATE_DEADLINE_SECS: u64 = 120;
const SHUTDOWN_HIBERNATE_DEADLINE_KEY: &str = "SHUTDOWN_HIBERNATE_DEADLINE_SECS";
const SHARED_SYNC_WRITE_SCOPE_KEY: &str = "SHARED_SYNC_WRITE_SCOPE";
const SHARED_RELEASE_SWEEP_KEY: &str = "SHARED_RELEASE_SWEEP";
const SHARED_TMP_TTL_SECS_KEY: &str = "SHARED_TMP_TTL_SECS";
pub const DEFAULT_SHARED_TMP_TTL_SECS: i64 = 7 * 24 * 60 * 60;

pub const VM_WORKLOAD_PREFIX: &str = "/vm/";
pub const DEFAULT_SHARED_BUCKET: &str = "magnet-shared";
pub const DEFAULT_SHARED_REGION: &str = "us-east-1";
pub const DEFAULT_SHARED_QUOTA_BYTES: i64 = 5 * 1024 * 1024 * 1024;
pub const MAX_SHARED_FILE_BYTES: i64 = 100 * 1024 * 1024;
pub const DEFAULT_FILES_AGENT_QUOTA_BYTES: i64 = 100 * 1024 * 1024;

pub const ETA_RESUME_SECS: i32 = 2;
pub const ETA_RESTORE_SECS: i32 = 15;
pub const ETA_COLD_SECS: i32 = 60;

#[derive(Debug)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "missing or invalid environment variable {}", self.0)
    }
}

impl std::error::Error for ConfigError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IdleTimers {
    pub pause_after: i64,
    pub hibernate_after: i64,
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DriverConfig {
    Fake,
    Firecracker(FirecrackerConfig),
}

#[derive(Debug, Clone)]
pub struct Config {
    pub database_url: String,
    pub idle: IdleTimers,
    pub idle_scan_interval: Duration,
    pub image_version: String,
    pub vm_driver: DriverConfig,
    pub vm_daemon_url_template: Option<String>,
    pub vm_daemon_tls_domain: String,
    pub shared_s3: Option<S3Config>,
    pub shared_quota_bytes: i64,
    pub files_agent_quota_bytes: i64,
    pub shared_sync_write_scope: SyncWriteScope,
    pub shared_release_sweep: ReleaseSweepMode,
    pub shared_tmp_ttl_secs: i64,
    pub claim_timeout: i64,
    pub vm_ready_timeout: Duration,
    pub keep_awake: KeepAwakeLimits,
    pub wake: WakeLimits,
    pub shutdown_hibernate_deadline: Duration,
}

fn shutdown_hibernate_deadline(
    get: &impl Fn(&str) -> Option<String>,
) -> Result<Duration, ConfigError> {
    let secs = match get(SHUTDOWN_HIBERNATE_DEADLINE_KEY) {
        None => DEFAULT_SHUTDOWN_HIBERNATE_DEADLINE_SECS,
        Some(v) => v
            .parse::<u64>()
            .map_err(|_| ConfigError(SHUTDOWN_HIBERNATE_DEADLINE_KEY.into()))?,
    };
    Ok(Duration::from_secs(secs))
}

fn shared_tmp_ttl_secs(get: &impl Fn(&str) -> Option<String>) -> Result<i64, ConfigError> {
    match get(SHARED_TMP_TTL_SECS_KEY).filter(|v| !v.is_empty()) {
        None => Ok(DEFAULT_SHARED_TMP_TTL_SECS),
        Some(v) => v
            .parse::<i64>()
            .ok()
            .filter(|&n| n >= 0)
            .ok_or_else(|| ConfigError(SHARED_TMP_TTL_SECS_KEY.into())),
    }
}

fn shared_sync_write_scope(
    get: &impl Fn(&str) -> Option<String>,
) -> Result<SyncWriteScope, ConfigError> {
    match get(SHARED_SYNC_WRITE_SCOPE_KEY).filter(|v| !v.is_empty()) {
        None => Ok(SyncWriteScope::default()),
        Some(v) => {
            SyncWriteScope::parse(&v).ok_or_else(|| ConfigError(SHARED_SYNC_WRITE_SCOPE_KEY.into()))
        }
    }
}

fn shared_release_sweep(
    get: &impl Fn(&str) -> Option<String>,
) -> Result<ReleaseSweepMode, ConfigError> {
    match get(SHARED_RELEASE_SWEEP_KEY).filter(|v| !v.is_empty()) {
        None => Ok(ReleaseSweepMode::default()),
        Some(v) => {
            ReleaseSweepMode::parse(&v).ok_or_else(|| ConfigError(SHARED_RELEASE_SWEEP_KEY.into()))
        }
    }
}

impl Config {
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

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
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| DEFAULT_SHARED_BUCKET.to_string()),
                region: get("SHARED_FILES_S3_REGION")
                    .unwrap_or_else(|| DEFAULT_SHARED_REGION.to_string()),
                access_key,
                secret_key,
            }),
            [None, None, None] => None,
            _ => {
                return Err(ConfigError("SHARED_FILES_S3_ENDPOINT".into()));
            }
        };
        let claim_timeout = Some(num(
            &get,
            "VM_CLAIM_TIMEOUT_SECS",
            DEFAULT_VM_CLAIM_TIMEOUT_SECS,
        )?)
        .filter(|t| *t >= MIN_VM_CLAIM_TIMEOUT_SECS)
        .ok_or_else(|| ConfigError("VM_CLAIM_TIMEOUT_SECS".into()))?;
        let ready_secs = match num(&get, "VM_READY_TIMEOUT_SECS", 0)? {
            0 => DEFAULT_VM_READY_TIMEOUT_SECS.min(claim_timeout - 1),
            t if t < claim_timeout => t,
            _ => return Err(ConfigError("VM_READY_TIMEOUT_SECS".into())),
        };
        let vm_ready_timeout = Duration::from_secs(ready_secs.unsigned_abs());
        let mut vm_driver = match get("VM_DRIVER").filter(|v| !v.is_empty()).as_deref() {
            None | Some("fake") => DriverConfig::Fake,
            Some("firecracker") => DriverConfig::Firecracker(FirecrackerConfig::from_lookup(&get)?),
            Some(_) => return Err(ConfigError("VM_DRIVER".into())),
        };
        if let DriverConfig::Firecracker(fc) = &mut vm_driver {
            let lease = Duration::from_secs(claim_timeout.unsigned_abs());
            fc.grow_timeout_secs = grow_budget(lease * DEADLINE_LEASES, vm_ready_timeout);
        }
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
            vm_driver,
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
            shared_sync_write_scope: shared_sync_write_scope(&get)?,
            shared_release_sweep: shared_release_sweep(&get)?,
            shared_tmp_ttl_secs: shared_tmp_ttl_secs(&get)?,
            claim_timeout,
            vm_ready_timeout,
            keep_awake: KeepAwakeLimits::from_lookup(&get)?,
            wake: WakeLimits::from_lookup(&get),
            shutdown_hibernate_deadline: shutdown_hibernate_deadline(&get)?,
        })
    }
}

#[cfg(test)]
mod tests;
