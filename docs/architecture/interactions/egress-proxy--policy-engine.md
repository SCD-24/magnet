<!-- generated:start edge:egress-proxy→policy-engine -->
# Interaction: Credential Egress → Policy Guard

- **Participants:** `egress-proxy` → `policy-engine`
- **Transport:** `gRPC mTLS (CheckEgress, RaiseEgressApproval; read only when EGRESS_VM_GATE_MODE is shadow or enforce) · CheckDevEgress and CheckPush for an agent with require gate on, only while NATIVE_DEVELOPMENT is on in the proxy: read-only code-host API hosts and checked git pushes; fail closed`
<!-- generated:end edge:egress-proxy→policy-engine -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
