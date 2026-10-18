//! Environment-driven configuration.

use std::fmt;
use std::path::PathBuf;
use std::time::Duration;

/// Env prefix for `GUARD_TLS_*` mTLS material.
pub const TLS_ENV_PREFIX: &str = "GUARD";
/// SPIFFE URI of the guard's own SVID.
pub const GUARD_SPIFFE_ID: &str = "spiffe://magnet.local/policy-guard";
/// Workload path of the only service allowed to call the approval RPCs.
pub const PLATFORM_API_WORKLOAD: &str = "/platform-api";
/// Workload path of the agent runtime, allowed to propose agent messages.
pub const AGENT_RUNTIME_WORKLOAD: &str = "/agent-runtime";
/// Tool ref that agent-message rules and approvals are evaluated under.
pub const AGENT_MESSAGE_TOOL_REF: &str = "magnet.send_agent_message";
/// Workload path of the channel gateway, allowed to relay channel approvals.
pub const CHANNEL_GATEWAY_WORKLOAD: &str = "/channel-gateway";
/// Default lifetime of a pending approval in seconds.
pub const APPROVAL_TTL_SECS: i64 = 86_400;
/// Lifetime of a pending approval for an unattended (routine) run: always 24 h, so an
/// unanswered approval expires and fails the task instead of waiting on a human.
pub const UNATTENDED_APPROVAL_TTL_SECS: i64 = 86_400;
/// Default `acr` value that counts as a step-up authentication.
pub const DEFAULT_STEP_UP_ACR: &str = "stepup";
/// Default maximum age of `auth_time` for a step-up, in seconds.
pub const DEFAULT_STEP_UP_MAX_AGE_SECS: i64 = 300;
/// Default per-request deadline for the intent judge, in milliseconds.
pub const DEFAULT_INTENT_JUDGE_TIMEOUT_MS: u64 = 5_000;
/// Default seconds a computer ALLOW stays executable. Must match the Computer Runtime's
/// `COMPUTER_DECISION_TTL_SECS` default, which both services read from the same variable.
pub const DEFAULT_COMPUTER_DECISION_TTL_SECS: i64 = 60;
/// Interval between periodic key pushes.
pub const KEY_PUSH_INTERVAL: Duration = Duration::from_secs(60);
/// First retry delay after a failed key push.
pub const KEY_PUSH_BACKOFF_MIN: Duration = Duration::from_secs(1);
/// Largest retry delay after failed key pushes.
pub const KEY_PUSH_BACKOFF_MAX: Duration = Duration::from_secs(30);

/// A required environment variable is missing or malformed.
#[derive(Debug)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "missing or invalid environment variable {}", self.0)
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
    /// `UserDirectory` gRPC URL.
    pub user_directory_url: String,
    /// Tool registry gRPC URL.
    pub tool_risk_url: String,
    /// Connector runner gRPC URL.
    pub executor_url: String,
    /// Model gateway gRPC URL.
    pub intent_judge_url: String,
    /// Deadline for one `IntentJudge.Judge` call; on expiry the stage is unavailable (ASK).
    pub intent_judge_timeout: Duration,
    /// Egress proxy `KeyDistribution` gRPC URL.
    pub egress_keys_url: String,
    /// Directory holding signing key PEMs and sidecar json files.
    pub signing_key_dir: PathBuf,
    /// Expected OIDC `iss`.
    pub oidc_issuer: String,
    /// Expected OIDC `aud`.
    pub oidc_audience: String,
    /// Optional JWKS endpoint override (otherwise discovered from the issuer).
    pub oidc_jwks_url: Option<String>,
    /// `acr` value that counts as step-up.
    pub step_up_acr: String,
    /// Maximum `auth_time` age for step-up, seconds.
    pub step_up_max_age_secs: i64,
    /// Temporal frontend address (`host:port`, scheme optional).
    pub temporal_address: String,
    /// Temporal namespace.
    pub temporal_namespace: String,
    /// Seconds a computer ALLOW stays executable (`COMPUTER_DECISION_TTL_SECS`, shared with the
    /// Computer Runtime): an older, never-executed ALLOW is superseded by a fresh proposal.
    pub computer_decision_ttl_secs: i64,
}

impl Config {
    /// Reads the configuration from the environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    /// Reads the configuration through `get` (an environment lookup).
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let req = |k: &str| get(k).ok_or_else(|| ConfigError(k.to_string()));
        let or = |k: &str, d: &str| get(k).unwrap_or_else(|| d.to_string());
        let max_age = match get("STEP_UP_MAX_AGE_SECS") {
            Some(v) => v
                .parse()
                .map_err(|_| ConfigError("STEP_UP_MAX_AGE_SECS".to_string()))?,
            None => DEFAULT_STEP_UP_MAX_AGE_SECS,
        };
        let judge_ms = match get("INTENT_JUDGE_TIMEOUT_MS").filter(|v| !v.is_empty()) {
            Some(v) => v
                .parse::<u64>()
                .ok()
                .filter(|ms| *ms > 0)
                .ok_or_else(|| ConfigError("INTENT_JUDGE_TIMEOUT_MS".to_string()))?,
            None => DEFAULT_INTENT_JUDGE_TIMEOUT_MS,
        };
        let computer_ttl = match get("COMPUTER_DECISION_TTL_SECS").filter(|v| !v.is_empty()) {
            Some(v) => v
                .parse::<i64>()
                .ok()
                .filter(|s| *s > 0)
                .ok_or_else(|| ConfigError("COMPUTER_DECISION_TTL_SECS".to_string()))?,
            None => DEFAULT_COMPUTER_DECISION_TTL_SECS,
        };
        Ok(Self {
            database_url: req("DATABASE_URL")?,
            user_directory_url: req("USER_DIRECTORY_URL")?,
            principals_url: req("PRINCIPALS_URL")?,
            tool_risk_url: req("TOOL_RISK_URL")?,
            executor_url: req("EXECUTOR_URL")?,
            intent_judge_url: req("INTENT_JUDGE_URL")?,
            intent_judge_timeout: Duration::from_millis(judge_ms),
            egress_keys_url: req("EGRESS_KEYS_URL")?,
            signing_key_dir: PathBuf::from(req("GUARD_SIGNING_KEY_DIR")?),
            oidc_issuer: req("OIDC_ISSUER")?,
            oidc_audience: req("OIDC_AUDIENCE")?,
            oidc_jwks_url: get("OIDC_JWKS_URL"),
            step_up_acr: or("STEP_UP_ACR", DEFAULT_STEP_UP_ACR),
            step_up_max_age_secs: max_age,
            temporal_address: req("TEMPORAL_ADDRESS")?,
            temporal_namespace: req("TEMPORAL_NAMESPACE")?,
            computer_decision_ttl_secs: computer_ttl,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn env(extra: &[(&str, &str)]) -> HashMap<String, String> {
        let base = [
            ("DATABASE_URL", "postgres://x"),
            ("PRINCIPALS_URL", "https://registry:1"),
            ("TOOL_RISK_URL", "https://tools:1"),
            ("EXECUTOR_URL", "https://exec:1"),
            ("INTENT_JUDGE_URL", "https://judge:1"),
            ("EGRESS_KEYS_URL", "https://egress:1"),
            ("GUARD_SIGNING_KEY_DIR", "/keys"),
            ("OIDC_ISSUER", "https://idp"),
            ("OIDC_AUDIENCE", "magnet"),
            ("USER_DIRECTORY_URL", "https://dir:1"),
            ("TEMPORAL_ADDRESS", "temporal:7233"),
            ("TEMPORAL_NAMESPACE", "default"),
        ];
        base.iter()
            .chain(extra.iter())
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    fn parse(vars: &HashMap<String, String>) -> Result<Config, ConfigError> {
        Config::from_lookup(|k| vars.get(k).cloned())
    }

    #[test]
    fn defaults_apply_when_optional_vars_are_unset() {
        let cfg = parse(&env(&[])).unwrap();
        assert_eq!(cfg.oidc_jwks_url, None);
        assert_eq!(cfg.temporal_address, "temporal:7233");
        assert_eq!(cfg.step_up_acr, DEFAULT_STEP_UP_ACR);
        assert_eq!(cfg.step_up_max_age_secs, 300);
        assert_eq!(cfg.intent_judge_timeout, Duration::from_millis(5000));
        assert_eq!(cfg.computer_decision_ttl_secs, 60);
    }

    #[test]
    fn computer_decision_ttl_is_configurable_and_must_be_positive() {
        let cfg = parse(&env(&[("COMPUTER_DECISION_TTL_SECS", "5")])).unwrap();
        assert_eq!(cfg.computer_decision_ttl_secs, 5);
        for bad in ["0", "-1", "x"] {
            let err = parse(&env(&[("COMPUTER_DECISION_TTL_SECS", bad)])).unwrap_err();
            assert_eq!(err.0, "COMPUTER_DECISION_TTL_SECS");
        }
    }

    #[test]
    fn judge_timeout_is_read_and_validated() {
        let cfg = parse(&env(&[("INTENT_JUDGE_TIMEOUT_MS", "750")])).unwrap();
        assert_eq!(cfg.intent_judge_timeout, Duration::from_millis(750));
        let empty = parse(&env(&[("INTENT_JUDGE_TIMEOUT_MS", "")])).unwrap();
        assert_eq!(empty.intent_judge_timeout, Duration::from_millis(5000));
        for bad in ["0", "soon", "-1"] {
            let vars = env(&[("INTENT_JUDGE_TIMEOUT_MS", bad)]);
            assert_eq!(parse(&vars).unwrap_err().0, "INTENT_JUDGE_TIMEOUT_MS");
        }
    }

    #[test]
    fn overrides_are_read() {
        let cfg = parse(&env(&[
            ("OIDC_JWKS_URL", "https://idp/jwks"),
            ("TEMPORAL_NAMESPACE", "prod"),
            ("STEP_UP_MAX_AGE_SECS", "60"),
        ]))
        .unwrap();
        assert_eq!(cfg.oidc_jwks_url.as_deref(), Some("https://idp/jwks"));
        assert_eq!(cfg.temporal_namespace, "prod");
        assert_eq!(cfg.step_up_max_age_secs, 60);
    }

    #[test]
    fn missing_or_malformed_values_are_errors() {
        for key in [
            "USER_DIRECTORY_URL",
            "TEMPORAL_ADDRESS",
            "TEMPORAL_NAMESPACE",
        ] {
            let mut vars = env(&[]);
            vars.remove(key);
            assert_eq!(parse(&vars).unwrap_err().0, key);
        }
        let bad = env(&[("STEP_UP_MAX_AGE_SECS", "soon")]);
        assert_eq!(parse(&bad).unwrap_err().0, "STEP_UP_MAX_AGE_SECS");
    }
}
