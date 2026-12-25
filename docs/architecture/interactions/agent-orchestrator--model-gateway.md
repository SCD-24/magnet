<!-- generated:start edge:agent-orchestrator→model-gateway -->
# Interaction: Agent Control → Model & Memory Services

- **Participants:** `agent-orchestrator` → `model-gateway`
- **Transport:** `gRPC (context build: recent turns, the memory items most relevant to the task text with recency as the tie-break, the agent's pinned documents, and whether retrieval is on - the memory tool is offered only then; Retrieval.Search to pick the skills that fit a task when an agent has more than the list holds)`
<!-- generated:end edge:agent-orchestrator→model-gateway -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
