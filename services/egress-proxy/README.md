# egress-proxy

The Egress Proxy is the only path for outbound requests carrying credentials: it verifies signed Execution Tokens, strips caller-supplied `Authorization`, injects credentials it owns and forwards the request.

## Listeners and config

- `PORT` (4210): `/healthz`.
- `GRPC_PORT` (4211): mTLS `guard.v1.KeyDistribution`; only `/policy-guard` may publish.
- `PORT_PROXY` (4212): HTTP forward proxy.
- `EGRESS_READONLY_ALLOWLIST` (empty): comma-separated hosts (exact, case-insensitive) that tokenless GET/HEAD may reach.
- `VAULT_ADDR`, `VAULT_TOKEN` (unset): Vault KV v2; unset means every credential lookup fails closed (502).
- `EGRESS_TLS_*`: mTLS material for the gRPC server.
- `LOG_LEVEL` (info).

## Behaviour

- Absolute-form requests only: `CONNECT` → 405, relative target → 400.
- Tokenless: only GET/HEAD to allowlisted hosts, forwarded without credentials; anything else → 403 `token_missing`.
- Token-bearing: verified against the current key set (empty set → 403 `token_invalid`). Checks: signature/`aud`/`exp`, destination (scheme/host/port/method, segment-safe `path_prefix`, `..` and `%2e` traversal rejected), body hash for non-GET/HEAD, then the `jti` use count (consumed only after every other check passes; in-memory, per replica, bounded, fail closed when full).
- `Authorization`, `Proxy-Authorization`, `X-Execution-Token` and hop-by-hop headers are always removed. If `cred` is set it is read from Vault `secret/data/users/<uid>/creds/<handle>` (`{data:{data:{header,value}}}`) and injected. Missing secret → 403 `credential_not_owned`; other Vault failures → 502 `credential_unavailable`. A use is already consumed in that case.
- Responses are streamed back; response headers containing the injected secret are dropped. Upstream redirects are not followed; request bodies are buffered (max 10 MiB).
- Tokenless requests also have `Cookie` removed; headers nominated by a `Connection` header are stripped in both directions.
- Deliberate bounds: request bodies are capped at 10 MiB (413 `body_too_large`). The replay cache holds a bounded number of live `jti`s (default 1,000,000); when full, new `jti`s are refused as `token_replayed` (fail closed). `path_prefix` matching is segment-safe: `/v1` matches `/v1` and `/v1/x` but not `/v10`; a prefix ending in `/` (e.g. `/v1/`) is a plain string prefix, so it matches `/v1/x` but not `/v1`; an empty prefix matches every path.
- Response bodies are not scrubbed of injected secrets (only headers are); upstreams that echo credentials in a body are out of scope.
- Credential handles allow `[A-Za-z0-9._-]` (max 128), excluding empty, `.` and `..`.
- 403 bodies are `{"reason": "<code>"}`.

## Reason codes

`token_missing`, `token_invalid`, `token_expired`, `token_replayed`, `destination_mismatch`, `body_mismatch`, `credential_not_owned`.

Tokens, secrets and the Vault token are never logged; only a hash of `jti` and the reason are.
