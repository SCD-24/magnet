# policy-guard

The Policy Guard is the sole authority for agent actions and approvals: it evaluates proposed actions, persists decisions, mints Execution Tokens, and records approval decisions and standing rules (sole writer of `policy.approval` and `policy.policy_rule`).

It serves `/healthz` (default port 4200) and the mTLS `guard.v1.PolicyGuard` gRPC server (default port 4201).

## RPCs

| RPC                     | Caller (SVID)        | Notes                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ProposeAction`         | `/agent/<id>`        | Evaluates one action; ASK creates an approval and `approval.requested`.                                                                                                                                                                                                                                                                                                   |
| `ProposeActions`        | `/agent/<id>`        | Batch form of `ProposeAction`.                                                                                                                                                                                                                                                                                                                                            |
| `DecideApproval`        | `/platform-api` only | Validates the user's OIDC token itself (JWKS), checks the echoed action hash, expiry and step-up (`write_irreversible`/`spend` need the step-up `acr` and a fresh `auth_time`), records the decision idempotently, appends `approval.decided` and signals the task workflow `approvalResolved` over Temporal gRPC. A repeat of the same decision succeeds and re-signals. |
| `ConvertApprovalToRule` | `/platform-api` only | Turns an approved action into a standing `allow` rule; never for always-ask actions. Idempotent per approval.                                                                                                                                                                                                                                                             |

Stable `FailedPrecondition` messages: `approval_expired`, `already_decided`, `action_hash_mismatch`, `step_up_required`, `not_approved`, `not_convertible`. `Unauthenticated` = bad token, `PermissionDenied` = disallowed caller or unknown user, `NotFound` = approval not visible to the user.

## Environment

Required: `DATABASE_URL`, `PRINCIPALS_URL`, `TOOL_RISK_URL`, `EXECUTOR_URL`, `INTENT_JUDGE_URL`, `EGRESS_KEYS_URL`, `GUARD_SIGNING_KEY_DIR`, `OIDC_ISSUER`, `OIDC_AUDIENCE`, `USER_DIRECTORY_URL`, `TEMPORAL_ADDRESS` (`host:port`, e.g. `localhost:7233`), `TEMPORAL_NAMESPACE`, plus the `GUARD_TLS_*` mTLS material.

Optional: `OIDC_JWKS_URL` (override; by default the JWKS is discovered from `${OIDC_ISSUER}/.well-known/openid-configuration`), `STEP_UP_ACR` (default `stepup`, the Keycloak LoA 2 acr in `infra/keycloak/magnet-realm.json`), `STEP_UP_MAX_AGE_SECS` (default `300`), `PORT`, `GRPC_PORT`, `LOG_LEVEL`.

User tokens are never logged.
