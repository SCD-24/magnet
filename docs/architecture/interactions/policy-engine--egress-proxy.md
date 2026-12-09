<!-- generated:start edge:policy-engine→egress-proxy -->
# Interaction: Policy Guard → Credential Egress

- **Participants:** `policy-engine` → `egress-proxy`
- **Transport:** `Signed Execution Token (Ed25519; agent, action hash, destination, credential handle, expiry) + key distribution`
<!-- generated:end edge:policy-engine→egress-proxy -->

## Contract

### Execution Token

PASETO `v4.public` (Ed25519) minted by the guard after ALLOW; the executor presents it in the `X-Execution-Token` header.

| Claim | Meaning |
|---|---|
| `jti` | Unique id; replay key. |
| `iss` | `policy-guard`. |
| `aud` | `egress-proxy`. |
| `sub` | `agent_id`. |
| `uid` | `user_id` resolved by the guard. |
| `tid` | `task_id`. |
| `ah` | Action Hash (see [agent-worker--policy-engine.md](agent-worker--policy-engine.md)). |
| `bh` | SHA-256 of the outbound request body (writes). |
| `dst` | {scheme, host, port, method, path_prefix}. |
| `cred` | Credential handle. |
| `iat` | Issued-at time. |
| `exp` | At most 60 s after `iat`. |
| `n` | Max uses (default 1). |

### Proxy verification

All must pass:

1. `kid` resolves in the current key set and the signature is valid.
2. `aud` = `egress-proxy`.
3. `exp` has not passed (≤5 s skew).
4. The request matches `dst` (scheme/host/port/method exact; path starts with `path_prefix`).
5. For writes, SHA-256 of the body = `bh`.
6. `jti` used fewer than `n` times (replay cache in memory per replica; the load balancer consistent-hashes on `jti`).
7. `cred` is resolved only if it belongs to `uid`.

### 403 reason codes

`token_missing`, `token_invalid`, `token_expired`, `token_replayed`, `destination_mismatch`, `body_mismatch`, `credential_not_owned`, `secret_not_attached_to_you`, `secret_prefix_mismatch`.

### Invariants

- The proxy strips caller-supplied `Authorization`; credentials are injected only by the proxy.
- Secrets are never echoed.
- Token contents are never logged.
- Tokenless requests may only GET/HEAD the read-only allowlist, with no credentials.
- The proxy fails closed when it has no valid key set.

## Auth

- Per request: Ed25519 signature checked against the guard's published keys.
- Key distribution: the guard pushes the public key set over mTLS gRPC (`PublishKeys`); only the guard's workload identity is accepted as publisher.

## Flow

### Request path

1. The guard allows, mints a token bound to `ah`/`dst`/`bh`/`cred` with a short `exp`, and dispatches the action plus token to the executor (Connector Runner, Code Tool Sandbox or Agent VM).
2. The executor sends the request via the proxy with `X-Execution-Token`.
3. The proxy verifies; failure = 403 + reason code.
4. The proxy strips `Authorization`, resolves `cred` (owned by `uid`), injects it, and forwards.
5. The response is returned without secrets.

### Key rotation

1. Publish the new key via `PublishKeys` at least 2× max `exp` (≥120 s) before use.
2. Switch the signing `kid`.
3. Keep the old key until all its tokens expire, then remove it.
4. A proxy with no valid key set rejects all token-bearing requests and allows only tokenless allowlisted reads.

## Code

- `crates/exec-token` – mint/verify, claims, key set, body hash.
- `proto/guard/v1/key_distribution.proto` – PublishKeys RPC and key-set message.
- `crates/service-kit/src/mtls.rs` – mTLS helpers.
- (planned, propose-action plan) `services/policy-guard/src/token/` – minting, key generation, rotation, PublishKeys push.
- (planned, egress-enforcement plan) `services/egress-proxy/src/{keys.rs,token/,proxy.rs,credentials.rs}` – key set, verification, destination/body checks, jti replay cache.
