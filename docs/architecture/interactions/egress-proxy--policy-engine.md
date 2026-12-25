<!-- generated:start edge:egress-proxy→policy-engine -->
# Interaction: Credential Egress → Policy Guard

- **Participants:** `egress-proxy` → `policy-engine`
- **Transport:** `gRPC mTLS (CheckEgress, RaiseEgressApproval; read only when EGRESS_VM_GATE_MODE is shadow or enforce) · CheckDevEgress and CheckPush for an agent with require gate on, asked whenever the proxy has a Guard client (gate mode shadow or enforce): read-only code-host API hosts and checked git pushes; fail closed · CheckSystemDevEgress for a system caller (root, no agent): the rule of its user while the user or any agent of the user has require gate on, the code-host rule alone when the VM's owner is not known, an IP literal refused; its pushes are refused without a Guard call; asked whenever the proxy has a Guard client; fail closed · CheckRegistryHost for a `nocred` install connection to a host that is not on the fixed registry allowlist: allowed only for a host the user added (step-up) and only while the agent's run is attended - an unattended run keeps the fixed list; asked whenever the proxy has a Guard client; an allow is kept at most 5 seconds per user, agent and host; fail closed`
<!-- generated:end edge:egress-proxy→policy-engine -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
