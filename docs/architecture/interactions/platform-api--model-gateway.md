<!-- generated:start edge:platform-api→model-gateway -->
# Interaction: Platform API → Model & Memory Services

- **Participants:** `platform-api` → `model-gateway`
- **Transport:** `gRPC (ListModels, ProviderConnections; memory list/correct/delete, BrainAdmin; KnowledgeAdmin: an agent's pinned documents, the user's embedding setting and index status; platform-api peer only)`
<!-- generated:end edge:platform-api→model-gateway -->

## Contract

- `ListModels(user_id)`: the models the user may select, limited to connected providers.
- `ResolveModel(user_id, task_class, provider?, model?)`: the effective `provider`/`model`, a `source` (`AGENT_OVERRIDE` | `CLASS_DEFAULT`) and a `status` (`OK` | `PROVIDER_NOT_CONNECTED` | `PROVIDER_NEEDS_REAUTH` | `MODEL_NOT_ALLOWED`). Never calls a provider; resolution failures are statuses, only a Vault outage fails the RPC (`Unavailable`). platform-api calls it only on `GET /v1/agents/{id}` (never on the list) and answers `effective_model: null` when the call fails.
- `ProviderConnections`: platform-api peer only; never returns secrets.

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
