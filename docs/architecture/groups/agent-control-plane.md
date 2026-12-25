<!-- generated:start group:agent-control-plane -->
# Logical Group: Trusted Control Plane (TypeScript)
- **Identifier**: `agent-control-plane`
- **Members**: 3

> A logical grouping of components (deployment boundary, bounded context, or scope marker). Groups have no connections of their own.

## Member Components

- **Platform API** (`platform-api`)
- **Agent Control** (`agent-orchestrator`)
- **Model & Memory Services** (`model-gateway`)

## Trace every hop (NOTE)

> **Trace every hop**: One OpenTelemetry trace spans user message -> channel gateway/router -> agent -> model call -> guard decision -> tool call -> delegated task. Every span carries agent_id and task_id, and trace context propagates across the Agent Bus and Temporal activities.

---
<!-- generated:end group:agent-control-plane -->

## Rationale

Seven TypeScript services that hold control state. Policy Guard, which is not in this group, decides on agent actions:

- **Platform API:** `services/platform-api`
- **Agent Control:** `services/agent-runtime`, `services/task-scheduler`, `services/agent-registry`, `services/tool-mcp-registry`
- **Model & Memory Services:** `services/model-gateway`, `services/memory-engine`

## Notes

_TODO (agent-owned): operational notes for this grouping._
