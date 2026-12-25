<!-- generated:start edge:computer-runtime→egress-proxy -->
# Interaction: Agent VMs → Credential Egress

- **Participants:** `computer-runtime` → `egress-proxy`
- **Transport:** `mTLS (SPIFFE computer-runtime to egress-proxy) over the vsock relay with MAGNET-VM preamble (v2 names the owner user id) and an optional MAGNET-AGENT line naming the agent or system traffic; TLS interception and credential injection for hosts with a user secret, opaque tunnel otherwise`
<!-- generated:end edge:computer-runtime→egress-proxy -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
