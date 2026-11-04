//! Structured per-request decision log. Carries no path, query, header or
//! token field by construction, so nothing sensitive can be logged here.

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
    /// Credential handle injected (never its value), on intercepted requests.
    pub cred: Option<String>,
}

/// Logs one `egress.decision` info line.
pub fn emit(d: &Decision) {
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
        cred = d.cred.as_deref().unwrap_or(""),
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
