<!-- generated:start group:agent-control-plane -->
# Logical Group: Trusted Control Plane (TypeScript)
- **Identifier**: `agent-control-plane`
- **Members**: 7

> A logical grouping of components (deployment boundary, bounded context, or scope marker). Groups have no connections of their own.

## Member Components

- **Agent Runtime** (`agent-orchestrator`)
- **Agent Registry** (`agent-registry`)
- **Task Scheduler** (`task-scheduler`)
- **Platform API** (`platform-api`)
- **Memory & Context Engine** (`memory-engine`)
- **Model Gateway** (`model-gateway`)
- **Tool & MCP Registry** (`tool-mcp-registry`)

## Trace every hop (NOTE)

> **Trace every hop**: One OpenTelemetry trace spans user message -> channel gateway/router -> agent -> model call -> guard decision -> tool call -> delegated task. Every span carries agent_id and task_id, and trace context propagates across the Agent Bus and Temporal activities.

---
<!-- generated:end group:agent-control-plane -->

## Rationale

_TODO (agent-owned): why these components form a group - deployment boundary, bounded context, or scope marker._

## Notes

_TODO (agent-owned): operational notes for this grouping._
