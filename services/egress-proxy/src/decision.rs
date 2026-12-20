use crate::vm::route_select::Tier;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReasonCode(pub &'static str);

pub const DESTINATION_DENIED: ReasonCode = ReasonCode("destination_denied");
pub const DESTINATION_NOT_ALLOWED: ReasonCode = ReasonCode("destination_not_allowed");
pub const DESTINATION_PRIVATE: ReasonCode = ReasonCode("destination_private");
pub const METHOD_NOT_ALLOWED: ReasonCode = ReasonCode("method_not_allowed");
pub const PORT_NOT_ALLOWED: ReasonCode = ReasonCode("port_not_allowed");
pub const VM_PREAMBLE_INVALID: ReasonCode = ReasonCode("vm_preamble_invalid");
pub const UPSTREAM_TIMEOUT: ReasonCode = ReasonCode("upstream_timeout");
pub const UPSTREAM_UNREACHABLE: ReasonCode = ReasonCode("upstream_unreachable");
pub const TUNNEL_CAP: ReasonCode = ReasonCode("tunnel_cap");
pub const VM_CONNECTION_CAP: ReasonCode = ReasonCode("vm_connection_cap");
pub const VM_BYTE_BUDGET: ReasonCode = ReasonCode("vm_byte_budget");
pub const APPROVAL_REQUIRED: ReasonCode = ReasonCode("approval_required");
pub const NO_ACTIVE_RUN: ReasonCode = ReasonCode("no_active_run");
pub const APPROVAL_DENIED: ReasonCode = ReasonCode("approval_denied");
pub const UNATTENDED_DESTINATION_NOT_ALLOWED: ReasonCode =
    ReasonCode("unattended_destination_not_allowed");
pub const GATE_UNAVAILABLE: ReasonCode = ReasonCode("gate_unavailable");
pub const NO_AGENT_IDENTITY: ReasonCode = ReasonCode("no_agent_identity");
pub const REGISTRY_NOT_ALLOWED: ReasonCode = ReasonCode("registry_not_allowed");
pub const REGISTRY_UNAVAILABLE: ReasonCode = ReasonCode("registry_unavailable");
pub const REGISTRY_BODY_NOT_ALLOWED: ReasonCode = ReasonCode("registry_body_not_allowed");
pub const USE_CONNECTOR: ReasonCode = ReasonCode("use_connector");
pub const PUSH_NO_PLAN: ReasonCode = ReasonCode("push_no_plan");
pub const PUSH_REF_NOT_ALLOWED: ReasonCode = ReasonCode("push_ref_not_allowed");
pub const PUSH_BASE_BRANCH: ReasonCode = ReasonCode("push_base_branch");
pub const PUSH_REF_DELETE: ReasonCode = ReasonCode("push_ref_delete");
pub const PUSH_UNREADABLE: ReasonCode = ReasonCode("push_unreadable");
pub const SECRET_WINDOW_UNAVAILABLE: ReasonCode = ReasonCode("secret_window_unavailable");
pub const DEV_GATE_UNAVAILABLE: ReasonCode = ReasonCode("dev_gate_unavailable");
pub const DEV_IP_LITERAL: ReasonCode = ReasonCode("dev_ip_literal");
pub const PUSH_NOT_GATE_COMMIT: ReasonCode = ReasonCode("push_not_gate_commit");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallerKind {
    Service,
    Vm,
}

impl CallerKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Service => "service",
            Self::Vm => "vm",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    Refuse,
}

impl Verdict {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Refuse => "refuse",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretWithheld {
    SystemCaller,
    PlacementUnavailable,
    NoAgentIdentity,
    NotAttachedToAgent,
    NeedsWindow,
    AttachedRecheckDenied,
}

impl SecretWithheld {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SystemCaller => "system_caller",
            Self::PlacementUnavailable => "placement_unavailable",
            Self::NoAgentIdentity => "no_agent_identity",
            Self::NotAttachedToAgent => "secret_not_attached_to_you",
            Self::NeedsWindow => "secret_needs_window",
            Self::AttachedRecheckDenied => "attached_recheck_denied",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub decision: Verdict,
    pub reason: &'static str,
    pub method: String,
    pub host: String,
    pub port: u16,
    pub status: u16,
    pub caller: CallerKind,
    pub vm_id: Option<String>,
    pub cred: Option<String>,
}

pub fn emit(d: &Decision) {
    emit_attributed(d, None, false);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredMatch {
    Route(Tier),
    ClientAuth,
    NoRoute,
}

impl CredMatch {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Route(tier) => tier.as_str(),
            Self::ClientAuth => "client_auth",
            Self::NoRoute => "none",
        }
    }
}

pub fn emit_attributed(d: &Decision, agent_id: Option<&str>, system: bool) {
    log_decision(d, agent_id, system, ("", ""), false);
}

pub fn emit_connect(
    d: &Decision,
    agent_id: Option<&str>,
    system: bool,
    (withheld, root_shared_vm): (Option<SecretWithheld>, bool),
) {
    log_decision(
        d,
        agent_id,
        system,
        ("", withheld.map_or("", SecretWithheld::as_str)),
        root_shared_vm,
    );
}

pub fn emit_intercepted(
    d: &Decision,
    agent_id: Option<&str>,
    system: bool,
    (matched, withheld): (CredMatch, Option<SecretWithheld>),
    root_shared_vm: bool,
) {
    let withheld = withheld.map_or("", SecretWithheld::as_str);
    log_decision(
        d,
        agent_id,
        system,
        (matched.as_str(), withheld),
        root_shared_vm,
    );
}

fn log_decision(
    d: &Decision,
    agent_id: Option<&str>,
    system: bool,
    labels: (&str, &str),
    root_shared_vm: bool,
) {
    let (cred_match, secret_withheld) = labels;
    tracing::info!(
        target: "egress.decision",
        decision = d.decision.as_str(),
        reason = d.reason,
        method = %d.method,
        host = %d.host,
        port = d.port,
        status = d.status,
        caller = d.caller.as_str(),
        vm_id = d.vm_id.as_deref().unwrap_or(""),
        agent_id = agent_id.unwrap_or(""),
        system,
        cred = d.cred.as_deref().unwrap_or(""),
        cred_match,
        secret_withheld,
        root_shared_vm,
    );
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateOutcome {
    WouldAllow,
    WouldAsk,
    CheckFailed,
}

impl GateOutcome {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WouldAllow => "would_allow",
            Self::WouldAsk => "would_ask",
            Self::CheckFailed => "check_failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateEvent {
    pub outcome: GateOutcome,
    pub reason: &'static str,
    pub agent_id: String,
    pub host: String,
}

pub fn emit_gate(e: &GateEvent) {
    tracing::info!(
        target: "egress.decision",
        decision = e.outcome.as_str(),
        reason = e.reason,
        host = %e.host,
        agent_id = %e.agent_id,
        caller = CallerKind::Vm.as_str(),
        gate = "shadow",
    );
}

pub fn emit_enforce(decision: &str, reason: &str, agent_id: &str, host: &str) {
    tracing::info!(
        target: "egress.decision",
        decision = %decision,
        reason = %reason,
        host = %host,
        agent_id = %agent_id,
        caller = CallerKind::Vm.as_str(),
        gate = "enforce",
    );
}

pub fn emit_tunnel_closed(
    host: &str,
    port: u16,
    bytes_up: u64,
    bytes_down: u64,
    duration_ms: u64,
    cause: &str,
) {
    tracing::info!(
        target: "egress.tunnel_closed",
        host = %host,
        port,
        bytes_up,
        bytes_down,
        duration_ms,
        cause = %cause,
    );
}
