<!-- generated:start edge:platform-api→policy-engine -->
# Interaction: Platform API → Policy Guard

- **Participants:** `platform-api` → `policy-engine`
- **Transport:** `gRPC (approval decisions, policy rules; gate settings: mode, switches, allowlist, bundles, run grants; pull-request approval choices: GetPrApproval, SetPrApproval)`
<!-- generated:end edge:platform-api→policy-engine -->

## Contract

### RPCs (`guard.v1.PolicyGuard`)

- `DecideApproval(approval_id, decision, action_hash, user_oidc_token)` – `action_hash` is echoed from the approval card.
- `ConvertApprovalToRule(approval_id, ...)` – turns an approved action into a standing policy_rule.

### Invariants

- Hash binding: a decision with `action_hash` ≠ the stored hash is rejected.
- Step-up: write-irreversible and spend approvals need `acr` at step-up level and `auth_time` within 5 min.
- Decisions are idempotent; a conflicting decision is rejected.
- A decision after `expires_at` fails; a sweeper expires stale approvals.
- `ConvertApprovalToRule` is never allowed for always-ask actions.
- SMS/email approvals via Channel Gateway are low-risk only and need the short approval code in the reply.
- The guard is the sole writer of approval and policy_rule.

> **Identity Provider edge:** the guard validates the user's OIDC token itself via the declared `policy-engine → identity-provider` connection (JWKS token validation, approval decisions, step-up acr/auth_time).

## Auth

- Service-to-service mTLS (workload identities).
- User authority comes only from the user's OIDC token in `DecideApproval`, validated by the guard via JWKS from the Identity Provider; the guard never trusts the Platform API's assertion of the acting user.
- Step-up: `acr` plus `auth_time` ≤ 5 min for write-irreversible and spend approvals.

## Flow

1. `ProposeAction` → ASK; the guard writes the approval row (Action Hash, `expires_at`) and appends `approval.requested` to the Event Log.
2. The workflow waits on the `approvalResolved` signal with a timer = `expires_at`.
3. The user sees the card (Web/Mobile via Platform API, or low-risk SMS/email via Channel Gateway).
4. The client calls `DecideApproval` with the echoed hash and OIDC token; the guard validates the token, checks hash, step-up and expiry, and records the decision idempotently.
5. The guard signals `approvalResolved` (see [policy-engine--identity-provider.md](policy-engine--identity-provider.md)).
6. On approve, the worker re-submits the identical ActionRequest with the same `request_id`. The guard recomputes the Action Hash from the re-sent request and allows only if it equals the approved hash, then re-checks deny rules, approval expiry, spend limit and agent mode as they stand now. It consumes the single-use approval, records ALLOW and forwards the action in one transaction, so the action runs exactly once (see [agent-worker--policy-engine.md](agent-worker--policy-engine.md)).
7. On deny or timeout the workflow continues without executing. A re-sent request gets DENY for a denied approval or EXPIRED for an expired one; after EXPIRED the agent must re-propose with a new `request_id`. The sweeper marks expired approvals.

## Code

No source exists yet. All entry points below are **planned**.

- (planned) `proto/guard/v1/*.proto` – DecideApproval, ConvertApprovalToRule.
- (planned) `services/policy-guard/src/api/` – approval decisions, step-up checks, expiry sweeper.
- Platform API caller: not yet assigned.
