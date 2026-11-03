# egress-proxy

The Egress Proxy is the only path for outbound requests carrying credentials: it verifies signed Execution Tokens, strips caller-supplied `Authorization`, injects credentials it owns and forwards the request.

## Listeners and config

- `PORT` (4210): `/healthz`.
- `GRPC_PORT` (4211): mTLS `guard.v1.KeyDistribution`; only `/policy-guard` may publish.
- `PORT_PROXY` (4212): HTTP forward proxy.
- `EGRESS_VM_PROXY_PORT` (unset): guest-VM forward proxy listener; unset means no listener. VM mode is never enabled on 4212. This port must never be published outside the host's VM network.
- `EGRESS_VM_DENYLIST`, `EGRESS_VM_ALLOWLIST` (empty): comma-separated hosts or `*.suffix` patterns (subdomains only) for the VM listener. Deny wins; a non-empty allowlist must match; empty allows every public host.
- `EGRESS_VM_TUNNEL_IDLE_MS` (300000): a VM tunnel with no bytes in either direction for this long is closed.
- `EGRESS_VM_MAX_TUNNELS` (512): concurrent VM tunnel cap across all VMs.
- `EGRESS_VM_MAX_CONNS_PER_VM` (64): concurrent CONNECT tunnels plus in-flight plain requests per `vm_id`, on top of the global tunnel cap.
- `EGRESS_VM_DAILY_BYTES_PER_VM` (21474836480 = 20 GiB): bytes per `vm_id` in a rolling 24 h window (hourly buckets), both directions: tunnel bytes up and down, and plain response bodies.
- `EGRESS_VM_MAX_RESPONSE_BYTES` (unset): response body cap for VM plain requests; unset means no cap, otherwise a positive integer (malformed is a startup error). Never inherits `EGRESS_MAX_RESPONSE_BYTES`.
- `EGRESS_IDLE_TIMEOUT_MS` (60000): on both listeners, a connection that does not deliver a complete request head within this time, including an idle keep-alive connection between requests, is closed.
- `EGRESS_READONLY_ALLOWLIST` (empty): comma-separated hosts (exact, case-insensitive) that tokenless GET/HEAD may reach.
- `EGRESS_PRIVATE_HOST_ALLOWLIST` (empty): comma-separated exact `host:port` entries allowed to resolve to private addresses (logged at startup as `egress.private_allowlist` when non-empty).
- `EGRESS_CONNECT_TIMEOUT_MS` (5000), `EGRESS_UPSTREAM_TIMEOUT_MS` (20000): connect and total upstream deadlines. Callers must set their own deadline strictly above this budget so the proxy (which knows the cause) answers first; connector-runner derives its `web_fetch` deadline as this value + 2 s and reads the same env name `EGRESS_UPSTREAM_TIMEOUT_MS`, so keep the two in sync when overriding.
- `EGRESS_MAX_RESPONSE_BYTES` (5242880): response body cap.
- `EGRESS_CRED_HOST_PINS` (empty): comma-separated `handle=host` pairs; a pinned credential may only be injected for that destination host. Malformed entries are a startup error.
- `VAULT_ADDR`, `VAULT_TOKEN` (unset): Vault KV v2; unset means every credential lookup fails closed (502).
- `EGRESS_TLS_*`: mTLS material for the gRPC server.
- `LOG_LEVEL` (info).

## Behaviour

- Absolute-form requests only: `CONNECT` → 405, relative target → 400.
- Tokenless: only GET/HEAD to allowlisted hosts, forwarded without credentials; anything else → 403 `token_missing`.
- Token-bearing: verified against the current key set (empty set → 403 `token_invalid`). Checks: signature/`aud`/`exp`, destination (scheme/host/port/method, segment-safe `path_prefix`, `..` and `%2e` traversal rejected), body hash for non-GET/HEAD, then the `jti` use count (consumed only after every other check passes; in-memory, per replica, bounded, fail closed when full).
- `Authorization`, `Proxy-Authorization`, `X-Execution-Token` and hop-by-hop headers are always removed. If `cred` is set it is read from Vault `secret/data/users/<uid>/creds/<handle>` (`{data:{data:{header,value}}}`) and injected. Missing secret → 403 `credential_not_owned`; other Vault failures → 502 `credential_unavailable`. A use is already consumed in that case.
- Responses are streamed back; response headers containing the injected secret are dropped. Request bodies are buffered (max 10 MiB).
- Destinations must be public: loopback, private, link-local, unique-local, CGNAT, multicast, reserved and IPv4-mapped equivalents, `localhost` and `*.localhost` are refused with 403 `destination_private` before any upstream request. DNS answers are filtered by the same table at connect time (rebinding-safe), unless the exact `host:port` is in `EGRESS_PRIVATE_HOST_ALLOWLIST`.
- Upstream timeouts: connect timeout and total deadline → 504 `upstream_timeout`; a body still streaming at the deadline is aborted (the status is already sent, so the caller only sees a broken stream). Callers' own deadlines must stay strictly above `EGRESS_UPSTREAM_TIMEOUT_MS` so the proxy answers or aborts first (connector-runner uses it + 2 s). Responses over `EGRESS_MAX_RESPONSE_BYTES`: a larger `Content-Length` → 502 `response_too_large` before any body; a streamed body crossing the cap ends in a body error, never silent truncation.
- Redirects: only when the token carries `rd` (max 3, not allowed together with `cred`). The proxy follows same-host/port or http→https (80→443) redirects, re-checking the address filter on every hop, rewriting the method to GET on 303 and on 301/302 for non-GET/HEAD, never sending `Cookie` across hops, and setting `x-magnet-final-url`. Cross-host or over-limit redirects are returned unchanged. Without `rd`, redirects are not followed.
- Credential host pinning: for a handle in `EGRESS_CRED_HOST_PINS`, `dst.host` must equal the pin (case-insensitive) after token verification and before any Vault call, else 403 `credential_host_mismatch`.
- Tokenless requests also have `Cookie` removed; headers nominated by a `Connection` header are stripped in both directions.
- Deliberate bounds: request bodies are capped at 10 MiB (413 `body_too_large`). The replay cache holds a bounded number of live `jti`s (default 1,000,000); when full, new `jti`s are refused as `token_replayed` (fail closed). `path_prefix` matching is segment-safe: `/v1` matches `/v1` and `/v1/x` but not `/v10`; a prefix ending in `/` (e.g. `/v1/`) is a plain string prefix, so it matches `/v1/x` but not `/v1`; an empty prefix matches every path.
- Response bodies are not scrubbed of injected secrets (only headers are); upstreams that echo credentials in a body are out of scope.
- Credential handles allow `[A-Za-z0-9._-]` (max 128), excluding empty, `.` and `..`.
- 403 bodies are `{"reason": "<code>"}`.

## Guest-VM listener

- Each TCP connection starts with `MAGNET-VM 1 <vm_id>\r\n` (max 80 bytes, within 5 s). A missing or invalid preamble is logged with reason `vm_preamble_invalid` and the connection is closed without an HTTP response. `vm_id` is attribution only, never authorization.
- `CONNECT host:443` only (other ports → 403 `port_not_allowed`). The host is normalized and checked against the deny/allow lists (403 `destination_denied` / `destination_not_allowed`). IP literals and every address of exactly one lookup must be public, and `localhost` names are refused (403 `destination_private`). Only the checked addresses are dialed, under one `EGRESS_CONNECT_TIMEOUT_MS` deadline (502 `upstream_unreachable`, 504 `upstream_timeout`). Over the tunnel cap → 503 `tunnel_cap`. On success the proxy answers 200 and relays bytes both ways until either side closes or the tunnel idles; no TLS termination, no credentials. Each closed tunnel logs one `egress.tunnel_closed` line (host, port, bytes up/down, duration, cause).
- Plain requests: GET/HEAD only (403 `method_not_allowed`), absolute-form `http` on port 80 or `https` on 443 (403 `port_not_allowed`), same host policy, forwarded with `Cookie` stripping as tokenless requests and no redirect following. `EGRESS_UPSTREAM_TIMEOUT_MS` bounds only connect and response headers; the body has no total deadline and no default size cap, and ends in a body error if no chunk arrives within `EGRESS_VM_TUNNEL_IDLE_MS` (timer reset on every chunk). `EGRESS_VM_MAX_RESPONSE_BYTES`, when set, refuses a larger `Content-Length` with 502 `response_too_large` and aborts a streamed body that crosses it.
- Per-VM limits, keyed by the preamble `vm_id` (written by the host-side relay, so one key per VM): a tunnel or plain request over `EGRESS_VM_MAX_CONNS_PER_VM` → 503 `vm_connection_cap`; once the window total reaches `EGRESS_VM_DAILY_BYTES_PER_VM`, new tunnels and plain requests → 429 `vm_byte_budget`. A transfer that crosses the budget is cut: the tunnel is closed (`egress.tunnel_closed` cause `byte_budget`) and a plain body ends in a body error. A slot is held until the tunnel closes or the plain body ends, and released on every error path. Counters are in-memory per proxy process and reset on restart.
- Execution tokens are never verified and no credential is ever injected on this listener; inbound `Authorization`, `Proxy-Authorization` and `X-Execution-Token` headers are stripped. Userinfo in the request URL (`http://user:pass@host/`) is passed through by the HTTP client as `Authorization: Basic`; that is the VM's own data, not an injected credential. `EGRESS_PRIVATE_HOST_ALLOWLIST` does not apply.

## Decision log

Every request on either listener logs exactly one info line with target `egress.decision`: `decision` (`allow`/`refuse`), `reason` (the refusal code, or `ok`), `method`, `host`, `port`, `status`, `caller` (`service`/`vm`) and `vm_id`. Paths, queries, headers and tokens are never logged.

## Reason codes

`token_missing`, `token_invalid`, `token_expired`, `token_replayed`, `destination_mismatch`, `body_mismatch`, `credential_not_owned`, `credential_host_mismatch`, `destination_private`; VM listener: `destination_denied`, `destination_not_allowed`, `method_not_allowed`, `port_not_allowed`; non-403: `upstream_timeout` (504), `upstream_unreachable` (502), `response_too_large` (502), `tunnel_cap` (503), `vm_connection_cap` (503), `vm_byte_budget` (429).

Tokens, secrets and the Vault token are never logged; only a hash of `jti` and the reason are.
