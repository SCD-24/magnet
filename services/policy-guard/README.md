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

Optional: `OIDC_JWKS_URL` (override; by default the JWKS is discovered from `${OIDC_ISSUER}/.well-known/openid-configuration`), `STEP_UP_ACR` (default `stepup`, the Keycloak LoA 2 acr in `infra/keycloak/magnet-realm.json`), `STEP_UP_MAX_AGE_SECS` (default `300`), `INTENT_JUDGE_TIMEOUT_MS` (default `5000`; per-request judge deadline, a miss answers ASK), `COMPUTER_KEYS_URL` (Computer Runtime gRPC `KeyDistribution` URL, e.g. `https://computer-runtime:4241`; unset or empty means no keys are pushed there, so computer and file actions are refused), `COMPUTER_DECISION_TTL_SECS` (default `60`, at most `300`), `PORT`, `GRPC_PORT`, `LOG_LEVEL`.

Key-set root key: `GUARD_KEYSET_ROOT_KEY_DIR` (optional) is a directory holding `root.pem`, a PKCS#8 Ed25519 private key with mode `0600` (group/other access stops startup). It is a separate secret from `GUARD_SIGNING_KEY_DIR`. The guard signs every key set it pushes with it (`signed_key_set`, audience `vm-daemon-keys`, valid for one hour, re-signed on every push), so VM daemons trust the set even though Computer Runtime relays it. When unset, the guard warns once at startup and pushes unsigned key sets, which VM daemons refuse. The VM image's `KEYSET_ROOT_PUBKEY` build arg is the raw public key in hex:

```sh
openssl pkey -in root.pem -pubout -outform DER | tail -c 32 | od -An -tx1 -v | tr -d ' \n'
```

Rotating the root key needs a new VM image.

User tokens, private keys and signed key sets are never logged.

## Tests

DB-backed integration tests run when `DATABASE_URL` is set (and fail instead of skipping when `REQUIRE_INTEGRATION_SERVICES=1`). Every test connection runs `SET ROLE` to `GUARD_TEST_DB_ROLE` (default `magnet`; a plain identifier) and then asserts that the role is neither `SUPERUSER` nor `BYPASSRLS`; otherwise row-level security would be bypassed and the RLS assertions would prove nothing. `DATABASE_URL` may therefore log in as a superuser (e.g. `postgres`) as long as it may `SET ROLE` to the unprivileged test role. Production `Store::connect` is unchanged.
