//! Structured per-request decision log. Carries no path, query, header or
//! token field by construction, so nothing sensitive can be logged here.

use crate::vm::route_select::Tier;

/// Reason code for a refusal; later attached to responses as an extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReasonCode(pub &'static str);

/// Destination matched the denylist.
pub const DESTINATION_DENIED: ReasonCode = ReasonCode("destination_denied");
/// Destination is not on a non-empty allowlist.
pub const DESTINATION_NOT_ALLOWED: ReasonCode = ReasonCode("destination_not_allowed");
/// Destination is, or resolves to, a non-public address.
pub const DESTINATION_PRIVATE: ReasonCode = ReasonCode("destination_private");
/// Plain-HTTP method other than GET/HEAD.
pub const METHOD_NOT_ALLOWED: ReasonCode = ReasonCode("method_not_allowed");
/// Destination port not permitted for this request kind.
pub const PORT_NOT_ALLOWED: ReasonCode = ReasonCode("port_not_allowed");
/// The VM preamble line was missing, malformed, too long or late.
pub const VM_PREAMBLE_INVALID: ReasonCode = ReasonCode("vm_preamble_invalid");
/// Connecting to the destination timed out.
pub const UPSTREAM_TIMEOUT: ReasonCode = ReasonCode("upstream_timeout");
/// Connecting to the destination failed.
pub const UPSTREAM_UNREACHABLE: ReasonCode = ReasonCode("upstream_unreachable");
/// The concurrent VM tunnel cap is reached.
pub const TUNNEL_CAP: ReasonCode = ReasonCode("tunnel_cap");
/// This VM already holds its maximum of concurrent connections.
pub const VM_CONNECTION_CAP: ReasonCode = ReasonCode("vm_connection_cap");
/// This VM spent its byte budget for the rolling 24 h window.
pub const VM_BYTE_BUDGET: ReasonCode = ReasonCode("vm_byte_budget");
/// The destination needs the user's approval; a card exists or was raised.
pub const APPROVAL_REQUIRED: ReasonCode = ReasonCode("approval_required");
/// The destination needs approval but the agent has no active run, so no card exists.
pub const NO_ACTIVE_RUN: ReasonCode = ReasonCode("no_active_run");
/// The user denied the destination for this agent and run, so no new card is raised.
pub const APPROVAL_DENIED: ReasonCode = ReasonCode("approval_denied");
/// The destination needs approval but nobody attends the task, so no card exists or is coming.
pub const UNATTENDED_DESTINATION_NOT_ALLOWED: ReasonCode =
    ReasonCode("unattended_destination_not_allowed");
/// The Guard gave no usable answer while the gate enforces.
pub const GATE_UNAVAILABLE: ReasonCode = ReasonCode("gate_unavailable");
/// The connection names no agent and no user while the gate enforces.
pub const NO_AGENT_IDENTITY: ReasonCode = ReasonCode("no_agent_identity");
/// A `nocred` connection asked for a host outside the registry list, or for plain HTTP.
pub const REGISTRY_NOT_ALLOWED: ReasonCode = ReasonCode("registry_not_allowed");
/// A `nocred` connection cannot be served: no interception CA is configured.
pub const REGISTRY_UNAVAILABLE: ReasonCode = ReasonCode("registry_unavailable");
/// A request on a `nocred` connection declared a body.
pub const REGISTRY_BODY_NOT_ALLOWED: ReasonCode = ReasonCode("registry_body_not_allowed");
/// A credential host is served by a connector; the stored credential is not for the VM.
pub const USE_CONNECTOR: ReasonCode = ReasonCode("use_connector");
/// A push to a repository for which the user has no plan.
pub const PUSH_NO_PLAN: ReasonCode = ReasonCode("push_no_plan");
/// A push to a ref the plan does not allow.
pub const PUSH_REF_NOT_ALLOWED: ReasonCode = ReasonCode("push_ref_not_allowed");
/// A push to the base branch of the plan.
pub const PUSH_BASE_BRANCH: ReasonCode = ReasonCode("push_base_branch");
/// A push that deletes a ref.
pub const PUSH_REF_DELETE: ReasonCode = ReasonCode("push_ref_delete");
/// A push the proxy cannot read exactly, or whose refusal reason it does not know.
pub const PUSH_UNREADABLE: ReasonCode = ReasonCode("push_unreadable");
/// The Guard could not say which secret windows are open (an error, a timeout or a full queue) for
/// an agent whose secret a window may unlock, so the request is refused, never sent without the
/// secret and never with it (#45). Fail closed.
pub const SECRET_WINDOW_UNAVAILABLE: ReasonCode = ReasonCode("secret_window_unavailable");
/// The Guard gave no usable answer to a development rule question.
pub const DEV_GATE_UNAVAILABLE: ReasonCode = ReasonCode("dev_gate_unavailable");
/// The host is an IP literal and the agent is gated.
pub const DEV_IP_LITERAL: ReasonCode = ReasonCode("dev_ip_literal");
/// A push whose commit is not the gate's commit.
pub const PUSH_NOT_GATE_COMMIT: ReasonCode = ReasonCode("push_not_gate_commit");

/// Who sent the request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallerKind {
    /// A token-authenticated service caller.
    Service,
    /// A guest VM.
    Vm,
}

impl CallerKind {
    /// Stable log value.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Service => "service",
            Self::Vm => "vm",
        }
    }
}

/// Outcome of a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// Forwarded.
    Allow,
    /// Refused.
    Refuse,
}

impl Verdict {
    /// Stable log value.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Refuse => "refuse",
        }
    }
}

/// Why a secret stored for the destination host was not attached to a VM CONNECT, so the connection
/// became an opaque tunnel (or an interception with no route). Logged as `secret_withheld` on the
/// CONNECT's `egress.decision` line. A fixed label: never a handle, a value or a path. Said only
/// when the host has at least one route and none is eligible for the caller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretWithheld {
    /// Root system traffic: it is never given a stored secret.
    SystemCaller,
    /// The agent claim could not be checked: the Guard gave no answer (fail closed).
    PlacementUnavailable,
    /// The connection names no agent: none was written, it has no owner to check against, or the
    /// Guard says the agent is not placed on this VM. Only all-agents secrets apply. With a Guard
    /// client such a connection is refused before any route lookup, so only gate mode `off` sets it.
    NoAgentIdentity,
    /// The agent is placed and may use attached secrets, but none on this host lists it.
    NotAttachedToAgent,
    /// The host has a secret for the agent that works only through a secret window, and none of the
    /// agent's windows is open (#45): an "ask me each time" secret, or a secret ticked for the agent
    /// while it is on the user's shared VM, where an agent's secret is never attached directly,
    /// whether or not root is on.
    NeedsWindow,
    /// The connection opened with attached secrets allowed (the agent's own isolated VM), but the
    /// Guard's check for this request said no (the agent is no longer placed there, or the Guard did
    /// not answer in time): a secret attached to the agent was left out of this request (#24).
    AttachedRecheckDenied,
}

impl SecretWithheld {
    /// Stable log value.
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

/// One allow/refuse decision. Deliberately has no path, query, header or
/// token field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    /// Allow or refuse.
    pub decision: Verdict,
    /// Refusal reason (or `ok`-style label for allows).
    pub reason: &'static str,
    /// HTTP method (`CONNECT` for tunnels).
    pub method: String,
    /// Destination host.
    pub host: String,
    /// Destination port.
    pub port: u16,
    /// HTTP status returned to the caller.
    pub status: u16,
    /// Caller class.
    pub caller: CallerKind,
    /// Guest VM id, when the caller is a VM.
    pub vm_id: Option<String>,
    /// Handle of the selected route's credential (never its value), on intercepted requests.
    pub cred: Option<String>,
}

/// Logs one `egress.decision` info line.
pub fn emit(d: &Decision) {
    emit_attributed(d, None, false);
}

/// How the credential of an intercepted request was chosen: the `cred_match` field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredMatch {
    /// A route was selected by this rule and its secret injected.
    Route(Tier),
    /// The selected route keeps the header the client already sent; nothing injected.
    ClientAuth,
    /// No route applies: nothing injected, the client's own headers go upstream.
    NoRoute,
}

impl CredMatch {
    /// Stable log value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Route(tier) => tier.as_str(),
            Self::ClientAuth => "client_auth",
            Self::NoRoute => "none",
        }
    }
}

/// [`emit`] plus the agent behind a VM request: `agent_id` is the agent's
/// ULID and `system` marks root system traffic. Empty and false when unknown.
pub fn emit_attributed(d: &Decision, agent_id: Option<&str>, system: bool) {
    log_decision(d, agent_id, system, ("", ""), false);
}

/// [`emit_attributed`] for a VM request that may be a CONNECT whose host has secrets none of which
/// is eligible for the caller: `withheld` says why (`secret_withheld` field, empty when `None`).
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

/// [`emit_attributed`] for a request on an intercepted connection, with how its credential was
/// chosen and, when a secret attached to the caller's agent was left out of this request, why
/// (`secret_withheld` field, empty when `None`).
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

/// `labels` is `cred_match` and `secret_withheld`; each is empty when it does not apply.
/// `root_shared_vm` is true while the caller's VM is the shared one and root can act as a sibling there
/// (the Guard's `shared_root`): a fact for the warning, never a reason a secret was withheld.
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

/// What the Guard's egress check answered for one VM request, or why it did not.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateOutcome {
    /// The Guard would let the request through without an approval.
    WouldAllow,
    /// The Guard would ask the user to approve the destination first.
    WouldAsk,
    /// No answer: the Guard errored, timed out or the check was not run.
    CheckFailed,
}

impl GateOutcome {
    /// Stable log value.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WouldAllow => "would_allow",
            Self::WouldAsk => "would_ask",
            Self::CheckFailed => "check_failed",
        }
    }
}

/// One shadow-gate observation. Refuses nothing; carries no path, query,
/// header or token field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateEvent {
    /// The Guard's answer, or `CheckFailed`.
    pub outcome: GateOutcome,
    /// Why: `allow`, `approval_required`, `no_agent_identity`, or the failure code.
    pub reason: &'static str,
    /// Agent ULID the check was for; empty when the connection named none.
    pub agent_id: String,
    /// Normalized destination host.
    pub host: String,
}

/// Logs one shadow-gate `egress.decision` info line.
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

/// Logs what the enforcing gate alone knows: a `user_control` allow or why a check failed. The
/// request's own `egress.decision` line carries the status.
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

/// Logs one `egress.tunnel_closed` info line.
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
