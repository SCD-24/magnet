<!-- generated:start group:enforcement-credentials-rust -->
# Logical Group: Enforcement & Credentials (Rust)
- **Identifier**: `enforcement-credentials-rust`
- **Members**: 2

> A logical grouping of components (deployment boundary, bounded context, or scope marker). Groups have no connections of their own.

## Member Components

- **Policy Guard** (`policy-engine`)
- **Credential Egress** (`egress-proxy`)

*No specific widgets have been placed in this group yet. Define guidelines, stack tech, or schemas in the workspace.*
<!-- generated:end group:enforcement-credentials-rust -->

## Rationale

Three Rust services that decide on actions or handle credentials:

- **Policy Guard:** `services/policy-guard`
- **Credential Egress:** `services/egress-proxy`, `services/oauth-broker`

## Notes

_TODO (agent-owned): operational notes for this grouping._
