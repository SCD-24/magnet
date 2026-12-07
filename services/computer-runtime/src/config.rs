//! Environment-driven configuration and fixed policy constants.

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
    MAX_PENDING_WAKES_PER_USER, MAX_WAKES_PER_AGENT_PER_DAY, MAX_WAKE_HOLD_SECS,
    MAX_WAKE_TIMEOUT_MINUTES, WAKE_DAILY_WINDOW_SECS,
};

/// Env prefix for `COMPUTER_TLS_*` mTLS material.
pub const TLS_ENV_PREFIX: &str = "COMPUTER";
/// Workload path of the Platform API, allowed to call the lifecycle RPCs.
pub const PLATFORM_API_WORKLOAD: &str = "/platform-api";
/// Workload path of the Agent Runtime, allowed to call the lifecycle RPCs.
pub const AGENT_RUNTIME_WORKLOAD: &str = "/agent-runtime";
/// Workload path of the Agent Worker, allowed to call `ExecuteComputerAction` only.
pub const AGENT_WORKER_WORKLOAD: &str = "/agent-worker";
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
/// Most seconds a start or wake waits for the VM daemon to answer over mTLS before the VM
/// fails. The configured default is this or one second under the claim timeout, if smaller.
pub const DEFAULT_VM_READY_TIMEOUT_SECS: i64 = 90;
/// Image new and reset VMs boot from.
pub const DEFAULT_IMAGE_VERSION: &str = "base-1";
/// Seconds the shutdown hibernate may take when `SHUTDOWN_HIBERNATE_DEADLINE_SECS` is unset
/// (2 minutes).
pub const DEFAULT_SHUTDOWN_HIBERNATE_DEADLINE_SECS: u64 = 120;
const SHUTDOWN_HIBERNATE_DEADLINE_KEY: &str = "SHUTDOWN_HIBERNATE_DEADLINE_SECS";
const SHARED_SYNC_WRITE_SCOPE_KEY: &str = "SHARED_SYNC_WRITE_SCOPE";
const SHARED_RELEASE_SWEEP_KEY: &str = "SHARED_RELEASE_SWEEP";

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

/// Which hypervisor backs the VM driver, from `VM_DRIVER`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DriverConfig {
    /// The in-memory fake; no real VMs are started. `FIRECRACKER_*` and `VM_ISSUER_CA_*` are
    /// ignored, so one deployment's env (Compose) serves both drivers.
    Fake,
    /// Firecracker microVMs, configured by `FIRECRACKER_*`.
    Firecracker(FirecrackerConfig),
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
    /// Target image (`VM_IMAGE_VERSION`): every cold boot uses it, and VMs on another image move
    /// onto it at safe points.
    pub image_version: String,
    /// Hypervisor driver (`VM_DRIVER`, default `fake`).
    pub vm_driver: DriverConfig,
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
    /// Whether the VM sync RPCs hold an agent to its write scope, its own folder and the folders
    /// of its rooms (`SHARED_SYNC_WRITE_SCOPE`: `enforce`, the default, or `off`).
    pub shared_sync_write_scope: SyncWriteScope,
    /// What the hourly sweep of released shared objects does (`SHARED_RELEASE_SWEEP`: `off`, the
    /// default, `log` or `delete`; #1430).
    pub shared_release_sweep: ReleaseSweepMode,
    /// Seconds a VM claim lives without renewal (`VM_CLAIM_TIMEOUT_SECS`, at least
    /// [`MIN_VM_CLAIM_TIMEOUT_SECS`]); a driver call is abandoned after three of them.
    pub claim_timeout: i64,
    /// How long a start or wake waits for the VM daemon to answer over mTLS
    /// (`VM_READY_TIMEOUT_SECS`, at least one second and under `claim_timeout`).
    pub vm_ready_timeout: Duration,
    /// Bounds of a background program's keep-awake time and the grace of an unanswered check
    /// (`PROGRAM_KEEP_AWAKE_*`).
    pub keep_awake: KeepAwakeLimits,
    /// Caps of `wake_when` (`WAKE_MAX_*`); an invalid value falls back to its default.
    pub wake: WakeLimits,
    /// How long the shutdown hibernate may take (`SHUTDOWN_HIBERNATE_DEADLINE_SECS`); zero
    /// turns it off.
    pub shutdown_hibernate_deadline: Duration,
}

/// `SHUTDOWN_HIBERNATE_DEADLINE_SECS` as whole seconds, zero included, or the default when unset.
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

/// `SHARED_SYNC_WRITE_SCOPE`, or [`SyncWriteScope::Enforce`] when unset or empty.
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

/// `SHARED_RELEASE_SWEEP`, or [`ReleaseSweepMode::Off`] when unset or empty.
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
                    .filter(|v| !v.is_empty())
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
        let claim_timeout = Some(num(
            &get,
            "VM_CLAIM_TIMEOUT_SECS",
            DEFAULT_VM_CLAIM_TIMEOUT_SECS,
        )?)
        .filter(|t| *t >= MIN_VM_CLAIM_TIMEOUT_SECS)
        .ok_or_else(|| ConfigError("VM_CLAIM_TIMEOUT_SECS".into()))?;
        // 0 only when unset: a set value must be positive.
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
