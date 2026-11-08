<!-- generated:start group:platform-infrastructure -->
# Logical Group: Platform Infrastructure
- **Identifier**: `platform-infrastructure`
- **Members**: 3

> A logical grouping of components (deployment boundary, bounded context, or scope marker). Groups have no connections of their own.

## Member Components

- **Identity Provider** (`identity-provider`)
- **Temporal** (`temporal`)
- **SPIRE (workload identity)** (`spire`)

## Cross-cutting, self-hostable (NOTE)

> **Cross-cutting, self-hostable**: All internal gRPC/HTTPS uses mTLS with SPIFFE ids (spiffe://magnet.local/<workload>) in the certificate SAN; those edges are implied and not drawn. Service certificates are static leaves, not SPIRE SVIDs: in Compose they are signed by the dev CA from the tls-init job (scripts/dev-all-tls.mjs), and in Helm they are read from Vault at magnet/<svc>/tls through ExternalSecrets. SPIRE issues only per-agent SVIDs (spiffe://magnet.local/agent/<id>, entries created by agent-runtime and fetched by agent-worker over the Delegated Identity API); it is optional (Helm spire.enabled, and both services run without it). Every dependency here and in State must stay self-hostable (Temporal, Keycloak, SPIRE, Vault, MinIO, Postgres). A managed service may be used only behind an adapter.

---
<!-- generated:end group:platform-infrastructure -->

## Rationale

_TODO (agent-owned): why these components form a group - deployment boundary, bounded context, or scope marker._

## Notes

_TODO (agent-owned): operational notes for this grouping._
