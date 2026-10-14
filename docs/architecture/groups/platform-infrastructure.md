<!-- generated:start group:platform-infrastructure -->
# Logical Group: Platform Infrastructure
- **Identifier**: `platform-infrastructure`
- **Members**: 3

> A logical grouping of components (deployment boundary, bounded context, or scope marker). Groups have no connections of their own.

## Member Components

- **Temporal** (`temporal`)
- **Identity Provider** (`identity-provider`)
- **Workload Identity** (`workload-identity`)

## Cross-cutting, self-hostable (NOTE)

> **Cross-cutting, self-hostable**: Every service gets a SPIFFE identity from Workload Identity, and agent instances get a per-agent identity, so all internal gRPC uses mTLS. Those edges are implied and not drawn. Every dependency here and in State must stay self-hostable (Temporal, Keycloak, SPIRE, Vault, MinIO, Postgres). A managed service may be used only behind an adapter.

---
<!-- generated:end group:platform-infrastructure -->

## Rationale

_TODO (agent-owned): why these components form a group - deployment boundary, bounded context, or scope marker._

## Notes

_TODO (agent-owned): operational notes for this grouping._
