//! Environment-driven configuration.

use std::fmt;
use std::path::PathBuf;
use std::time::Duration;

/// Env prefix for `GUARD_TLS_*` mTLS material.
pub const TLS_ENV_PREFIX: &str = "GUARD";
/// SPIFFE URI of the guard's own SVID.
pub const GUARD_SPIFFE_ID: &str = "spiffe://magnet.local/policy-guard";
/// Default lifetime of a pending approval in seconds.
pub const APPROVAL_TTL_SECS: i64 = 86_400;
/// Interval between periodic key pushes.
pub const KEY_PUSH_INTERVAL: Duration = Duration::from_secs(60);
/// First retry delay after a failed key push.
pub const KEY_PUSH_BACKOFF_MIN: Duration = Duration::from_secs(1);
/// Largest retry delay after failed key pushes.
pub const KEY_PUSH_BACKOFF_MAX: Duration = Duration::from_secs(30);

/// A required environment variable is missing.
#[derive(Debug)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "missing environment variable {}", self.0)
    }
}

impl std::error::Error for ConfigError {}

/// Service configuration.
#[derive(Debug, Clone)]
pub struct Config {
    /// Postgres connection string.
    pub database_url: String,
    /// Agent Registry gRPC URL.
    pub principals_url: String,
    /// Tool registry gRPC URL.
    pub tool_risk_url: String,
    /// Connector runner gRPC URL.
    pub executor_url: String,
    /// Model gateway gRPC URL.
    pub intent_judge_url: String,
    /// Egress proxy `KeyDistribution` gRPC URL.
    pub egress_keys_url: String,
    /// Directory holding signing key PEMs and sidecar json files.
    pub signing_key_dir: PathBuf,
}

fn required(key: &str) -> Result<String, ConfigError> {
    std::env::var(key).map_err(|_| ConfigError(key.to_string()))
}

impl Config {
    /// Reads the configuration from the environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Ok(Self {
            database_url: required("DATABASE_URL")?,
            principals_url: required("PRINCIPALS_URL")?,
            tool_risk_url: required("TOOL_RISK_URL")?,
            executor_url: required("EXECUTOR_URL")?,
            intent_judge_url: required("INTENT_JUDGE_URL")?,
            egress_keys_url: required("EGRESS_KEYS_URL")?,
            signing_key_dir: PathBuf::from(required("GUARD_SIGNING_KEY_DIR")?),
        })
    }
}
