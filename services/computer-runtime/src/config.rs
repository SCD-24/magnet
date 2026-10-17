//! Environment-driven configuration and fixed policy constants.

use std::fmt;
use std::time::Duration;

/// Env prefix for `COMPUTER_TLS_*` mTLS material.
pub const TLS_ENV_PREFIX: &str = "COMPUTER";
/// Workload path of the Platform API, allowed to call the lifecycle RPCs.
pub const PLATFORM_API_WORKLOAD: &str = "/platform-api";
/// Workload path of the Agent Runtime, allowed to call the lifecycle RPCs.
pub const AGENT_RUNTIME_WORKLOAD: &str = "/agent-runtime";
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
/// Image new and reset VMs boot from.
pub const DEFAULT_IMAGE_VERSION: &str = "base-1";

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
    /// gRPC URL of a VM's daemon with `{vm_id}` standing for the VM id; `None` disables real
    /// desktops (the in-memory fake is used).
    pub vm_daemon_url_template: Option<String>,
    /// Server name the VM daemon's certificate must carry.
    pub vm_daemon_tls_domain: String,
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
            vm_daemon_url_template: get("VM_DAEMON_URL_TEMPLATE").filter(|v| !v.is_empty()),
            vm_daemon_tls_domain: get("VM_DAEMON_TLS_DOMAIN")
                .unwrap_or_else(|| DEFAULT_VM_DAEMON_TLS_DOMAIN.to_string()),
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
    fn defaults_apply_when_optional_vars_are_unset() {
        let cfg = parse(&[("DATABASE_URL", "postgres://x")]).unwrap();
        assert_eq!(cfg.idle, IdleTimers::default());
        assert_eq!(cfg.idle.pause_after, 600);
        assert_eq!(cfg.idle.hibernate_after, 7_200);
        assert_eq!(cfg.image_version, DEFAULT_IMAGE_VERSION);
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
