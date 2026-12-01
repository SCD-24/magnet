//! Environment-driven configuration.

use std::fmt;
use std::path::PathBuf;
use std::time::Duration;

use crate::clients::PayloadKey;

/// Env prefix for `GUARD_TLS_*` mTLS material.
pub const TLS_ENV_PREFIX: &str = "GUARD";
/// Workload path of the only service allowed to call the approval RPCs.
pub const PLATFORM_API_WORKLOAD: &str = "/platform-api";
/// Workload path of the agent runtime, allowed to propose agent messages and delegations.
pub const AGENT_RUNTIME_WORKLOAD: &str = "/agent-runtime";
/// Tool ref that agent-message rules and approvals are evaluated under.
pub const AGENT_MESSAGE_TOOL_REF: &str = "magnet.send_agent_message";
/// Tool ref that delegation rules and approvals are evaluated under.
pub const DELEGATE_TOOL_REF: &str = "magnet.delegate";
/// Deepest a delegated task may sit below the user's own task.
pub const MAX_DELEGATION_DEPTH: i32 = 2;
/// Tool ref that sub-agent spawn rules and approvals are evaluated under.
pub const SPAWN_SUBAGENT_TOOL_REF: &str = "magnet.spawn_subagent";
/// Default most sub-agents running at once under one root task (`SUB_AGENT_MAX_CONCURRENT`).
pub const DEFAULT_SUB_AGENT_MAX_CONCURRENT: i32 = 20;
/// Default deepest a sub-agent may sit below the user's task (`SUB_AGENT_MAX_DEPTH`).
pub const DEFAULT_SUB_AGENT_MAX_DEPTH: i32 = 2;
/// Default most sub-agents one root task may ever create (`SUB_AGENT_MAX_TOTAL`).
pub const DEFAULT_SUB_AGENT_MAX_TOTAL: i32 = 50;
/// What a sub-agent can never be granted nor use, whatever its parent holds. An entry is
/// `tool_id:action`, `tool_id:*` (every action) or a bare tool ref. Every non-tool action kind
/// (message, `request_review`, handoff, broadcast, `agent_request`, delegate) is refused from a
/// sub-agent task separately. Approval-requiring actions are grantable and still ask the user.
/// The `plan:*` entries are the lead's plan actions: a sub-agent reads its plan, reports on its
/// own task and writes notes, and never changes the plan itself. `work_item:*` is the lead's
/// work-item tool: only the lead of a task works items (`work_item_lead_only`, migration 0261), and
/// deleting a sub-agent purges the items it owns, so the Guard refuses the grant too. `ask_user:*`
/// is never held by a sub-agent: its turn has no reply surface the user watches, so a question it
/// filed would sit in a child thread nobody sees until it expired (#958 L1 of the #1314 review).
pub const NEVER_GRANTABLE_TO_SUB_AGENTS: &[&str] = &[
    "secrets:*",
    "routines:*",
    "skills:propose",
    "rooms:post",
    "computer:exec_root",
    "computer:install_packages",
    "plan:create",
    "plan:update",
    "plan:verify",
    "plan:review",
    "plan:finding",
    "plan:checks",
    "plan:ship",
    "plan:state",
    "work_item:*",
    "ask_user:*",
    DELEGATE_TOOL_REF,
    AGENT_MESSAGE_TOOL_REF,
];
/// Deepest a delegation started in a room may go: the lead's delegate cannot delegate again.
pub const MAX_ROOM_DELEGATION_DEPTH: i32 = 1;
/// Tool ref of the approval raised for a host the egress proxy refused.
pub const EGRESS_TOOL_REF: &str = "magnet.egress";
/// Action kind of that approval.
pub const EGRESS_ACTION_KIND: &str = "EGRESS";
/// Destination prefix of that approval. Not a URL, so the approval never converts to a rule.
pub const EGRESS_DESTINATION_PREFIX: &str = "egress:";
/// Workload path of the channel gateway, allowed to relay channel approvals.
pub const CHANNEL_GATEWAY_WORKLOAD: &str = "/channel-gateway";
/// Workload path of the MCP tool registry, the only caller allowed to introspect an MCP server.
pub const TOOL_REGISTRY_WORKLOAD: &str = "/tool-mcp-registry";
/// Default lifetime of a pending approval in seconds.
pub const APPROVAL_TTL_SECS: i64 = 86_400;
/// Lifetime of a pending approval for an unattended (routine) run: always 24 h, so an
/// unanswered approval expires and fails the task instead of waiting on a human.
pub const UNATTENDED_APPROVAL_TTL_SECS: i64 = 86_400;
/// Seconds a run grant stays valid at most; it also ends when its run has no unfinished task.
pub const RUN_GRANT_TTL_SECS: i64 = 86_400;
/// Default `acr` value that counts as a step-up authentication.
pub const DEFAULT_STEP_UP_ACR: &str = "stepup";
/// Default maximum age of `auth_time` for a step-up, in seconds. Platform API's
/// `STEP_UP_MAX_AGE_SECS` and the Keycloak realm's `loa-max-age` must equal it; the check is
/// `infra/step-up-max-age.test.ts`, so change them together.
pub const DEFAULT_STEP_UP_MAX_AGE_SECS: i64 = 300;
/// Default per-request deadline for the intent judge, in milliseconds.
pub const DEFAULT_INTENT_JUDGE_TIMEOUT_MS: u64 = 5_000;
/// Default seconds a computer ALLOW stays executable. Only the guard reads
/// `COMPUTER_DECISION_TTL_SECS`; the Computer Runtime enforces the signed token's own expiry.
pub const DEFAULT_COMPUTER_DECISION_TTL_SECS: i64 = 60;
/// Lifetime of a control token in seconds; Platform API renews it every 20 s while the user's
/// take-over lasts.
pub const CONTROL_TOKEN_TTL_SECS: u64 = 60;
/// Interval between periodic key pushes.
pub const KEY_PUSH_INTERVAL: Duration = Duration::from_secs(60);
/// First retry delay after a failed key push.
pub const KEY_PUSH_BACKOFF_MIN: Duration = Duration::from_secs(1);
/// Largest retry delay after failed key pushes.
pub const KEY_PUSH_BACKOFF_MAX: Duration = Duration::from_secs(30);
/// Interval between sweeps for decided approvals whose workflow signal is unconfirmed.
pub const RESIGNAL_INTERVAL: Duration = Duration::from_secs(15);
/// Most unconfirmed approvals re-signalled per sweep.
pub const RESIGNAL_BATCH: i32 = 100;
/// Longest one sweep may take before it counts as a failure.
pub const RESIGNAL_TIMEOUT: Duration = Duration::from_secs(60);
/// First retry delay after a failed sweep.
pub const RESIGNAL_BACKOFF_MIN: Duration = Duration::from_secs(5);
/// Largest retry delay after failed sweeps.
pub const RESIGNAL_BACKOFF_MAX: Duration = Duration::from_secs(120);
/// Interval between retention sweeps (the first runs at startup).
pub const SWEEP_INTERVAL: Duration = Duration::from_hours(1);
/// How long an expired execution token or room-chain scope is kept before the sweep deletes it.
pub const TOKEN_RETENTION: Duration = Duration::from_hours(24);
/// Most rows of each kind one retention sweep deletes or expires.
pub const SWEEP_BATCH: u64 = 1_000;
/// Most users one retention sweep visits.
pub const SWEEP_USER_BATCH: i32 = 500;

/// Environment variable holding the Temporal payload key (`<keyId>:<base64>`, rotation list).
const PAYLOAD_KEY_VAR: &str = "TEMPORAL_PAYLOAD_KEY";
/// Environment variable selecting the destination gate mode.
const GATE_MODE_VAR: &str = "GATE_MODE";
/// The egress proxy's VM gate. The computer taint exemption applies only in `enforce`.
const VM_GATE_MODE_VAR: &str = "EGRESS_VM_GATE_MODE";
/// The per-routine grant stage of #860: off (default) reads nothing, shadow logs, enforce refuses.
const ROUTINE_GRANT_MODE_VAR: &str = "ROUTINE_GRANT_MODE";
/// With `1`, production accepts `GATE_MODE=off` (the documented rollback).
const GATE_ALLOW_OFF_VAR: &str = "GATE_MODE_ALLOW_OFF";

/// What the destination gate does with a tool call to a host that is not allowed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum GateMode {
    /// The gate does not run: no query, no log, no effect on any decision.
    #[default]
    Off,
    /// The gate only logs what it would decide.
    Shadow,
    /// The gate decides.
    Enforce,
}

impl GateMode {
    /// The name `GATE_MODE` spells this mode with.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Shadow => "shadow",
            Self::Enforce => "enforce",
        }
    }

    /// Reads `var`; unset or empty is off and any other unknown value is an error.
    fn from_var(var: &str, get: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        match get(var).as_deref() {
            None | Some("" | "off") => Ok(Self::Off),
            Some("shadow") => Ok(Self::Shadow),
            Some("enforce") => Ok(Self::Enforce),
            Some(_) => Err(ConfigError(var.to_string())),
        }
    }
}

/// Production must choose `GATE_MODE` on purpose: unset or empty is refused, and so is `off`
/// unless `GATE_MODE_ALLOW_OFF=1`. Outside production nothing is checked. The error names `GATE_MODE`.
pub fn check_gate_mode_in_production(
    production: bool,
    get: impl Fn(&str) -> Option<String>,
) -> Result<(), ConfigError> {
    if !production {
        return Ok(());
    }
    let allow_off = get(GATE_ALLOW_OFF_VAR).as_deref() == Some("1");
    match get(GATE_MODE_VAR).as_deref() {
        None | Some("") => Err(ConfigError(GATE_MODE_VAR.to_string())),
        Some("off") if !allow_off => Err(ConfigError(GATE_MODE_VAR.to_string())),
        Some(_) => Ok(()),
    }
}

/// Production encrypts the Temporal signal payload: `TEMPORAL_PAYLOAD_KEY` must be set and
/// non-empty, like in the TypeScript services (#906, #946). Outside production nothing is
/// checked here. The error names the variable.
pub fn check_payload_key_in_production(
    production: bool,
    get: impl Fn(&str) -> Option<String>,
) -> Result<(), ConfigError> {
    if production && get(PAYLOAD_KEY_VAR).is_none_or(|v| v.is_empty()) {
        return Err(ConfigError(PAYLOAD_KEY_VAR.to_string()));
    }
    Ok(())
}

/// With `1`, production accepts a plaintext `http://` OIDC issuer or JWKS URL.
const OIDC_ALLOW_INSECURE_VAR: &str = "OIDC_ALLOW_INSECURE_HTTP";

/// Production fetches OIDC discovery and keys only over TLS: `OIDC_ISSUER` and, when set and
/// non-empty, `OIDC_JWKS_URL` must start with `https://` (ASCII case-insensitive) unless
/// `OIDC_ALLOW_INSECURE_HTTP=1`. Outside production nothing is checked. The error names the variable.
pub fn check_oidc_https_in_production(
    production: bool,
    get: impl Fn(&str) -> Option<String>,
) -> Result<(), ConfigError> {
    if !production || get(OIDC_ALLOW_INSECURE_VAR).as_deref() == Some("1") {
        return Ok(());
    }
    let is_https = |url: &str| {
        url.get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
    };
    let issuer = get("OIDC_ISSUER").unwrap_or_default();
    let jwks = get("OIDC_JWKS_URL").filter(|v| !v.is_empty());
    let checks = [("OIDC_ISSUER", Some(issuer)), ("OIDC_JWKS_URL", jwks)];
    for (var, value) in checks {
        if value.is_some_and(|v| !is_https(&v)) {
            return Err(ConfigError(format!(
                "{var}: must be https:// in production \
                 (or set {OIDC_ALLOW_INSECURE_VAR}=1 to accept plaintext deliberately)"
            )));
        }
    }
    Ok(())
}

/// A required environment variable is missing or malformed.
#[derive(Debug)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "missing or invalid environment variable {}", self.0)
    }
}

impl std::error::Error for ConfigError {}

/// Client certificate of the Temporal frontend connection (PEM file paths).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TemporalTls {
    /// Client certificate chain (`TEMPORAL_TLS_CERT`).
    pub cert: PathBuf,
    /// Client private key (`TEMPORAL_TLS_KEY`).
    pub key: PathBuf,
    /// CA bundle the frontend's certificate must chain to (`TEMPORAL_TLS_CA`).
    pub ca: PathBuf,
    /// Name the frontend's certificate is verified for (`TEMPORAL_TLS_SERVER_NAME`); `None`
    /// verifies the host of `TEMPORAL_ADDRESS`.
    pub server_name: Option<String>,
}

/// Variables naming the Temporal client certificate files; all set or all unset.
const TEMPORAL_TLS_FILE_VARS: [&str; 3] =
    ["TEMPORAL_TLS_CERT", "TEMPORAL_TLS_KEY", "TEMPORAL_TLS_CA"];

impl TemporalTls {
    /// Reads the Temporal TLS variables; empty counts as unset. `None` when none of the files
    /// is set; an error naming the variables when only some are.
    fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Option<Self>, ConfigError> {
        let set = |k: &str| get(k).filter(|v| !v.is_empty());
        let [cert, key, ca] = TEMPORAL_TLS_FILE_VARS.map(set);
        match (cert, key, ca) {
            (None, None, None) if set("TEMPORAL_TLS_SERVER_NAME").is_some() => Err(ConfigError(
                "TEMPORAL_TLS_SERVER_NAME needs TEMPORAL_TLS_CERT, TEMPORAL_TLS_KEY and TEMPORAL_TLS_CA"
                    .to_string(),
            )),
            (None, None, None) => Ok(None),
            (Some(cert), Some(key), Some(ca)) => Ok(Some(Self {
                cert: PathBuf::from(cert),
                key: PathBuf::from(key),
                ca: PathBuf::from(ca),
                server_name: set("TEMPORAL_TLS_SERVER_NAME"),
            })),
            _ => {
                let missing: Vec<&str> = TEMPORAL_TLS_FILE_VARS
                    .into_iter()
                    .filter(|k| set(k).is_none())
                    .collect();
                Err(ConfigError(format!(
                    "{}: TEMPORAL_TLS_CERT, TEMPORAL_TLS_KEY and TEMPORAL_TLS_CA must be set together",
                    missing.join(", ")
                )))
            }
        }
    }
}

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
    /// Computer Runtime `KeyDistribution` gRPC URL (`COMPUTER_KEYS_URL`); unset or empty means
    /// the guard pushes no keys to the runtime, which then refuses computer and file actions.
    pub computer_keys_url: Option<String>,
    /// Directory holding signing key PEMs and sidecar json files.
    pub signing_key_dir: PathBuf,
    /// Directory holding the key-set root key `root.pem` (`GUARD_KEYSET_ROOT_KEY_DIR`); unset or
    /// empty means key sets are pushed unsigned, which VM daemons refuse.
    pub keyset_root_key_dir: Option<PathBuf>,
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
    /// Client certificate for the Temporal frontend (`TEMPORAL_TLS_*`); `None` connects in
    /// plaintext (dev).
    pub temporal_tls: Option<TemporalTls>,
    /// Key that encrypts the `approvalResolved` signal payload (`TEMPORAL_PAYLOAD_KEY`); `None`
    /// (unset or empty) sends it as plain JSON (dev and Compose).
    pub temporal_payload_key: Option<PayloadKey>,
    /// Seconds a computer ALLOW stays executable (`COMPUTER_DECISION_TTL_SECS`): an older, never-executed ALLOW is superseded by a fresh proposal.
    pub computer_decision_ttl_secs: i64,
    /// Most sub-agents running at once under one root task (`SUB_AGENT_MAX_CONCURRENT`).
    pub sub_agent_max_concurrent: i32,
    /// Deepest a sub-agent may sit below the user's task (`SUB_AGENT_MAX_DEPTH`).
    pub sub_agent_max_depth: i32,
    /// Most sub-agents one root task may ever create (`SUB_AGENT_MAX_TOTAL`).
    pub sub_agent_max_total: i32,
    /// Destination gate mode (`GATE_MODE`).
    pub gate_mode: GateMode,
    /// VM egress gate (`EGRESS_VM_GATE_MODE`). Off and shadow ask on a tainted computer write.
    pub vm_gate_mode: GateMode,
    /// Per-routine grant stage (`ROUTINE_GRANT_MODE`); off by default.
    pub routine_grant_mode: GateMode,
}

impl Config {
    /// Reads the configuration from the environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    /// Reads the configuration through `get` (an environment lookup).
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let gate_mode = GateMode::from_var(GATE_MODE_VAR, &get)?;
        let vm_gate_mode = GateMode::from_var(VM_GATE_MODE_VAR, &get)?;
        let routine_grant_mode = GateMode::from_var(ROUTINE_GRANT_MODE_VAR, &get)?;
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
                .filter(|s| {
                    u64::try_from(*s)
                        .is_ok_and(|s| (1..=exec_token::MAX_ACTION_TOKEN_TTL_SECS).contains(&s))
                })
                .ok_or_else(|| ConfigError("COMPUTER_DECISION_TTL_SECS".to_string()))?,
            None => DEFAULT_COMPUTER_DECISION_TTL_SECS,
        };
        let positive = |k: &str, d: i32| -> Result<i32, ConfigError> {
            match get(k).filter(|v| !v.is_empty()) {
                Some(v) => v
                    .parse::<i32>()
                    .ok()
                    .filter(|n| *n > 0)
                    .ok_or_else(|| ConfigError(k.to_string())),
                None => Ok(d),
            }
        };
        let sub_agent_max_concurrent =
            positive("SUB_AGENT_MAX_CONCURRENT", DEFAULT_SUB_AGENT_MAX_CONCURRENT)?;
        let sub_agent_max_depth = positive("SUB_AGENT_MAX_DEPTH", DEFAULT_SUB_AGENT_MAX_DEPTH)?;
        let sub_agent_max_total = positive("SUB_AGENT_MAX_TOTAL", DEFAULT_SUB_AGENT_MAX_TOTAL)?;
        Ok(Self {
            sub_agent_max_concurrent,
            sub_agent_max_depth,
            sub_agent_max_total,
            computer_keys_url: get("COMPUTER_KEYS_URL").filter(|v| !v.is_empty()),
            database_url: req("DATABASE_URL")?,
            user_directory_url: req("USER_DIRECTORY_URL")?,
            principals_url: req("PRINCIPALS_URL")?,
            tool_risk_url: req("TOOL_RISK_URL")?,
            executor_url: req("EXECUTOR_URL")?,
            intent_judge_url: req("INTENT_JUDGE_URL")?,
            intent_judge_timeout: Duration::from_millis(judge_ms),
            egress_keys_url: req("EGRESS_KEYS_URL")?,
            signing_key_dir: PathBuf::from(req("GUARD_SIGNING_KEY_DIR")?),
            keyset_root_key_dir: get("GUARD_KEYSET_ROOT_KEY_DIR")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from),
            oidc_issuer: req("OIDC_ISSUER")?,
            oidc_audience: req("OIDC_AUDIENCE")?,
            oidc_jwks_url: get("OIDC_JWKS_URL"),
            step_up_acr: or("STEP_UP_ACR", DEFAULT_STEP_UP_ACR),
            step_up_max_age_secs: max_age,
            temporal_address: req("TEMPORAL_ADDRESS")?,
            temporal_namespace: req("TEMPORAL_NAMESPACE")?,
            temporal_tls: TemporalTls::from_lookup(&get)?,
            // A malformed value is an error that names the variable, never the value.
            temporal_payload_key: get(PAYLOAD_KEY_VAR)
                .filter(|v| !v.is_empty())
                .map(|v| PayloadKey::parse(&v))
                .transpose()
                .map_err(|_| ConfigError(PAYLOAD_KEY_VAR.to_string()))?,
            computer_decision_ttl_secs: computer_ttl,
            gate_mode,
            vm_gate_mode,
            routine_grant_mode,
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
    fn sub_agent_limits_default_and_reject_bad_values() {
        let cfg = parse(&env(&[])).unwrap();
        assert_eq!(cfg.sub_agent_max_concurrent, 20);
        assert_eq!(cfg.sub_agent_max_depth, 2);
        assert_eq!(cfg.sub_agent_max_total, 50);
        let set = parse(&env(&[
            ("SUB_AGENT_MAX_CONCURRENT", "5"),
            ("SUB_AGENT_MAX_DEPTH", "3"),
            ("SUB_AGENT_MAX_TOTAL", "7"),
        ]))
        .unwrap();
        assert_eq!(
            (set.sub_agent_max_concurrent, set.sub_agent_max_depth),
            (5, 3)
        );
        assert_eq!(set.sub_agent_max_total, 7);
        for key in [
            "SUB_AGENT_MAX_CONCURRENT",
            "SUB_AGENT_MAX_DEPTH",
            "SUB_AGENT_MAX_TOTAL",
        ] {
            for bad in ["0", "-1", "x", "1.5"] {
                assert_eq!(parse(&env(&[(key, bad)])).unwrap_err().0, key, "{bad}");
            }
        }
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
    fn computer_decision_ttl_is_bounded_by_the_action_token_ceiling() {
        let max = exec_token::MAX_ACTION_TOKEN_TTL_SECS.to_string();
        let ok = parse(&env(&[("COMPUTER_DECISION_TTL_SECS", &max)])).unwrap();
        assert_eq!(ok.computer_decision_ttl_secs, 300);
        let over = (exec_token::MAX_ACTION_TOKEN_TTL_SECS + 1).to_string();
        let err = parse(&env(&[("COMPUTER_DECISION_TTL_SECS", &over)])).unwrap_err();
        assert_eq!(err.0, "COMPUTER_DECISION_TTL_SECS");
    }

    #[test]
    fn gate_mode_defaults_to_off_and_an_unknown_value_is_an_error() {
        let unset = parse(&env(&[])).unwrap();
        assert_eq!(unset.gate_mode, GateMode::Off);
        assert_eq!(unset.vm_gate_mode, GateMode::Off);
        for (value, want) in [
            ("", GateMode::Off),
            ("off", GateMode::Off),
            ("shadow", GateMode::Shadow),
            ("enforce", GateMode::Enforce),
        ] {
            let cfg = parse(&env(&[("GATE_MODE", value)])).unwrap();
            assert_eq!(cfg.gate_mode, want, "{value}");
        }
        for bad in ["on", "ENFORCE", "enforce "] {
            let err = parse(&env(&[("GATE_MODE", bad)])).unwrap_err();
            assert_eq!(err.0, "GATE_MODE", "{bad}");
        }
        assert_eq!(unset.routine_grant_mode, GateMode::Off);
        let vm = parse(&env(&[("EGRESS_VM_GATE_MODE", "enforce")])).unwrap();
        assert_eq!(vm.vm_gate_mode, GateMode::Enforce);
        assert_eq!(vm.gate_mode, GateMode::Off);
    }

    #[test]
    fn the_routine_grant_stage_is_off_unless_set_and_an_unknown_value_is_an_error() {
        for (value, want) in [
            ("", GateMode::Off),
            ("off", GateMode::Off),
            ("shadow", GateMode::Shadow),
            ("enforce", GateMode::Enforce),
        ] {
            let cfg = parse(&env(&[("ROUTINE_GRANT_MODE", value)])).unwrap();
            assert_eq!(cfg.routine_grant_mode, want, "{value}");
            assert_eq!(cfg.gate_mode, GateMode::Off, "independent of GATE_MODE");
        }
        for bad in ["on", "true", "1", "Enforce"] {
            let err = parse(&env(&[("ROUTINE_GRANT_MODE", bad)])).unwrap_err();
            assert_eq!(err.0, "ROUTINE_GRANT_MODE", "{bad}");
        }
    }

    #[test]
    fn production_refuses_an_unset_or_off_gate_mode_unless_off_is_allowed() {
        let check = |pairs: &[(&str, &str)]| {
            let e = env(pairs);
            check_gate_mode_in_production(true, |k| e.get(k).cloned())
        };
        for bad in [&[][..], &[("GATE_MODE", "")], &[("GATE_MODE", "off")]] {
            assert_eq!(check(bad).unwrap_err().0, "GATE_MODE", "{bad:?}");
        }
        for ok in ["shadow", "enforce"] {
            assert!(check(&[("GATE_MODE", ok)]).is_ok(), "{ok}");
        }
        assert!(check(&[("GATE_MODE", "off"), ("GATE_MODE_ALLOW_OFF", "1")]).is_ok());
        for not_one in ["", "0", "true"] {
            let pairs = [("GATE_MODE", "off"), ("GATE_MODE_ALLOW_OFF", not_one)];
            assert!(check(&pairs).is_err(), "{not_one}");
        }
        assert!(check(&[("GATE_MODE_ALLOW_OFF", "1")]).is_err());
    }

    #[test]
    fn the_payload_key_is_optional_and_a_malformed_one_is_refused_without_echo() {
        let key = format!("k1:{}", "A".repeat(43) + "=");
        assert_eq!(parse(&env(&[])).unwrap().temporal_payload_key, None);
        assert_eq!(
            parse(&env(&[("TEMPORAL_PAYLOAD_KEY", "")]))
                .unwrap()
                .temporal_payload_key,
            None
        );
        let cfg = parse(&env(&[("TEMPORAL_PAYLOAD_KEY", &key)])).unwrap();
        assert_eq!(cfg.temporal_payload_key.unwrap().id(), "k1");
        let list = format!("k2:{},{key}", "A".repeat(43) + "=");
        let cfg = parse(&env(&[("TEMPORAL_PAYLOAD_KEY", &list)])).unwrap();
        assert_eq!(cfg.temporal_payload_key.unwrap().id(), "k2");
        let secret = "k1:c2VjcmV0LXNlY3JldA==";
        let err = parse(&env(&[("TEMPORAL_PAYLOAD_KEY", secret)])).unwrap_err();
        assert_eq!(err.0, "TEMPORAL_PAYLOAD_KEY");
        assert!(!err.to_string().contains("c2VjcmV0"));
    }

    #[test]
    fn production_refuses_an_unset_or_empty_payload_key() {
        let check = |production: bool, pairs: &[(&str, &str)]| {
            let e = env(pairs);
            check_payload_key_in_production(production, |k| e.get(k).cloned())
        };
        for bad in [&[][..], &[("TEMPORAL_PAYLOAD_KEY", "")]] {
            assert_eq!(check(true, bad).unwrap_err().0, "TEMPORAL_PAYLOAD_KEY");
            assert!(check(false, bad).is_ok());
        }
        assert!(check(true, &[("TEMPORAL_PAYLOAD_KEY", "k1:x")]).is_ok());
    }

    #[test]
    fn production_refuses_a_plaintext_oidc_url_unless_allowed() {
        let check = |pairs: &[(&str, &str)]| {
            let e = env(pairs);
            check_oidc_https_in_production(true, |k| e.get(k).cloned())
        };
        for bad in ["http://idp", "HTTP://idp", "idp:8080", "", "https:/idp"] {
            let err = check(&[("OIDC_ISSUER", bad)]).unwrap_err();
            assert!(err.0.starts_with("OIDC_ISSUER:"), "{bad}: {}", err.0);
            let msg = err.to_string();
            assert!(msg.contains("https://"), "{msg}");
            assert!(msg.contains("OIDC_ALLOW_INSECURE_HTTP=1"), "{msg}");
        }
        for ok in ["https://idp", "HTTPS://idp", "Https://idp/realms/magnet"] {
            assert!(check(&[("OIDC_ISSUER", ok)]).is_ok(), "{ok}");
        }
        let jwks = [
            ("OIDC_ISSUER", "https://idp"),
            ("OIDC_JWKS_URL", "http://idp/jwks"),
        ];
        assert!(check(&jwks).unwrap_err().0.starts_with("OIDC_JWKS_URL:"));
        assert!(check(&[("OIDC_ISSUER", "https://idp"), ("OIDC_JWKS_URL", "")]).is_ok());
        let both = [
            ("OIDC_ISSUER", "https://i"),
            ("OIDC_JWKS_URL", "HTTPS://i/j"),
        ];
        assert!(check(&both).is_ok());
        let allowed = [
            ("OIDC_ISSUER", "http://idp"),
            ("OIDC_JWKS_URL", "http://idp/jwks"),
            ("OIDC_ALLOW_INSECURE_HTTP", "1"),
        ];
        assert!(check(&allowed).is_ok());
        for not_one in ["", "0", "true", "yes"] {
            let pairs = [
                ("OIDC_ISSUER", "http://idp"),
                ("OIDC_ALLOW_INSECURE_HTTP", not_one),
            ];
            assert!(check(&pairs).is_err(), "{not_one}");
        }
    }

    #[test]
    fn outside_production_a_plaintext_oidc_url_is_accepted() {
        let e = env(&[
            ("OIDC_ISSUER", "http://idp"),
            ("OIDC_JWKS_URL", "http://idp/j"),
        ]);
        assert!(check_oidc_https_in_production(false, |k| e.get(k).cloned()).is_ok());
    }

    #[test]
    fn outside_production_an_unset_gate_mode_is_still_accepted() {
        let none = env(&[]);
        assert!(check_gate_mode_in_production(false, |k| none.get(k).cloned()).is_ok());
        let off = env(&[("GATE_MODE", "off")]);
        assert!(check_gate_mode_in_production(false, |k| off.get(k).cloned()).is_ok());
    }

    #[test]
    fn computer_keys_url_is_optional() {
        assert_eq!(parse(&env(&[])).unwrap().computer_keys_url, None);
        let empty = parse(&env(&[("COMPUTER_KEYS_URL", "")])).unwrap();
        assert_eq!(empty.computer_keys_url, None);
        let set = parse(&env(&[(
            "COMPUTER_KEYS_URL",
            "https://computer-runtime:4241",
        )]))
        .unwrap();
        assert_eq!(
            set.computer_keys_url.as_deref(),
            Some("https://computer-runtime:4241")
        );
    }

    #[test]
    fn keyset_root_key_dir_is_optional() {
        assert_eq!(parse(&env(&[])).unwrap().keyset_root_key_dir, None);
        let empty = parse(&env(&[("GUARD_KEYSET_ROOT_KEY_DIR", "")])).unwrap();
        assert_eq!(empty.keyset_root_key_dir, None);
        let set = parse(&env(&[(
            "GUARD_KEYSET_ROOT_KEY_DIR",
            "/var/run/magnet/guard-root-key",
        )]))
        .unwrap();
        assert_eq!(
            set.keyset_root_key_dir,
            Some(PathBuf::from("/var/run/magnet/guard-root-key"))
        );
    }

    #[test]
    fn temporal_tls_is_unset_when_no_file_is_set() {
        assert_eq!(parse(&env(&[])).unwrap().temporal_tls, None);
        let empty = parse(&env(&[
            ("TEMPORAL_TLS_CERT", ""),
            ("TEMPORAL_TLS_KEY", ""),
            ("TEMPORAL_TLS_CA", ""),
            ("TEMPORAL_TLS_SERVER_NAME", ""),
        ]))
        .unwrap();
        assert_eq!(empty.temporal_tls, None);
    }

    #[test]
    fn a_temporal_server_name_without_files_is_an_error() {
        let err = parse(&env(&[("TEMPORAL_TLS_SERVER_NAME", "temporal")])).unwrap_err();
        assert!(
            err.to_string().contains("TEMPORAL_TLS_SERVER_NAME needs"),
            "{err}"
        );
    }

    const TEMPORAL_TLS_FILES: [(&str, &str); 3] = [
        ("TEMPORAL_TLS_CERT", "/tls/client.crt"),
        ("TEMPORAL_TLS_KEY", "/tls/client.key"),
        ("TEMPORAL_TLS_CA", "/tls/ca.crt"),
    ];

    #[test]
    fn temporal_tls_is_read_when_every_file_is_set() {
        let cfg = parse(&env(&TEMPORAL_TLS_FILES)).unwrap();
        assert_eq!(
            cfg.temporal_tls,
            Some(TemporalTls {
                cert: PathBuf::from("/tls/client.crt"),
                key: PathBuf::from("/tls/client.key"),
                ca: PathBuf::from("/tls/ca.crt"),
                server_name: None,
            })
        );
        let mut named = TEMPORAL_TLS_FILES.to_vec();
        named.push(("TEMPORAL_TLS_SERVER_NAME", "temporal-frontend"));
        let tls = parse(&env(&named)).unwrap().temporal_tls.unwrap();
        assert_eq!(tls.server_name.as_deref(), Some("temporal-frontend"));
        let mut empty_name = TEMPORAL_TLS_FILES.to_vec();
        empty_name.push(("TEMPORAL_TLS_SERVER_NAME", ""));
        let tls = parse(&env(&empty_name)).unwrap().temporal_tls.unwrap();
        assert_eq!(tls.server_name, None);
    }

    #[test]
    fn a_partial_temporal_tls_set_is_an_error_naming_the_missing_variables() {
        for skip in 0..TEMPORAL_TLS_FILES.len() {
            let mut vars = TEMPORAL_TLS_FILES.to_vec();
            let (missing, _) = vars.remove(skip);
            let err = parse(&env(&vars)).unwrap_err();
            assert!(err.0.starts_with(&format!("{missing}:")), "{}", err.0);
            assert!(err.to_string().contains("must be set together"), "{err}");
            vars.push((missing, ""));
            let err = parse(&env(&vars)).unwrap_err();
            assert!(err.0.starts_with(&format!("{missing}:")), "{}", err.0);
        }
        let only_cert = parse(&env(&TEMPORAL_TLS_FILES[..1])).unwrap_err();
        assert!(
            only_cert
                .0
                .starts_with("TEMPORAL_TLS_KEY, TEMPORAL_TLS_CA:"),
            "{}",
            only_cert.0
        );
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
