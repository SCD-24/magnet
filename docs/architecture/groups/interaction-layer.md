<!-- generated:start group:interaction-layer -->
# Logical Group: Interaction
- **Identifier**: `interaction-layer`
- **Members**: 2

> A logical grouping of components (deployment boundary, bounded context, or scope marker). Groups have no connections of their own.

## Member Components

- **Web App** (`web-app`)
- **Ingress Gateway** (`event-ingestion`)

*No specific widgets have been placed in this group yet. Define guidelines, stack tech, or schemas in the workspace.*
<!-- generated:end group:interaction-layer -->

## Rationale

Where users and outside channels reach the system:

- **Web App:** `apps/web-app`
- **Ingress Gateway:** `services/event-ingestion`, `services/channel-gateway`

## Notes

_TODO (agent-owned): operational notes for this grouping._
