<!-- generated:start edge:agent-worker→model-gateway -->
# Interaction: Agent Execution → Model & Memory Services

- **Participants:** `agent-worker` → `model-gateway`
- **Transport:** `gRPC mTLS (model calls; BrainLookup lessons, fail-open, knowledge only; Retrieval.Search for the memory tool - ranked snippets from the caller agent's memories, history and skills, answered as untrusted tool output, unavailable while retrieval is off)`
<!-- generated:end edge:agent-worker→model-gateway -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
