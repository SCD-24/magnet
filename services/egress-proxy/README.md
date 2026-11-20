# egress-proxy

The Egress Proxy is the only path for outbound requests carrying credentials: it verifies signed Execution Tokens, strips caller-supplied `Authorization`, injects credentials it owns and forwards the request.

## Listeners and config

- `PORT` (4210): `/healthz`.
- `GRPC_PORT` (4211): mTLS `guard.v1.KeyDistribution`; only `/policy-guard` may publish.
- `PORT_PROXY` (4212): HTTP forward proxy. Internal: Compose does not publish it to the host (`compose.unpublish: [proxy]` in `deploy/services.yaml`); in-network clients such as connector-runner reach it at `http://egress-proxy:4212`.
- `EGRESS_VM_PROXY_PORT` (unset): guest-VM forward proxy listener; unset means no listener. VM mode is never enabled on 4212. This port must never be published outside the host's VM network. It accepts only mTLS, using the `EGRESS_TLS_*` material; unusable material is a startup error when this is set.
- `EGRESS_VM_DENYLIST`, `EGRESS_VM_ALLOWLIST` (empty): comma-separated hosts or `*.suffix` patterns (subdomains only) for the VM listener. Deny wins; a non-empty allowlist must match; empty allows every public host.
- `EGRESS_VM_TUNNEL_IDLE_MS` (300000): a VM tunnel with no bytes in either direction for this long is closed.
- `EGRESS_VM_MAX_TUNNELS` (512): concurrent VM tunnel cap across all VMs.
- `EGRESS_VM_MAX_CONNS_PER_VM` (64): concurrent CONNECT tunnels plus in-flight plain requests per `vm_id`, on top of the global tunnel cap.
- `EGRESS_VM_DAILY_BYTES_PER_VM` (21474836480 = 20 GiB): bytes per `vm_id` in a rolling 24 h window (hourly buckets), both directions: tunnel bytes up and down, and plain response bodies.
- `EGRESS_VM_MAX_RESPONSE_BYTES` (unset): response body cap for VM plain requests; unset means no cap, otherwise a positive integer (malformed is a startup error). Never inherits `EGRESS_MAX_RESPONSE_BYTES`.
- `EGRESS_VM_CA_CERT`, `EGRESS_VM_CA_KEY` (unset): paths of the PEM CA certificate and its PKCS#8 key used for TLS interception. Both unset (or blank) leaves interception off. A CA without `VAULT_ADDR`/`VAULT_TOKEN` also leaves interception off: there are no secrets to inject, so startup logs one warning and VM HTTPS is tunnelled. With Vault configured, a Vault error still refuses (below). One without the other, an unreadable file, invalid PEM, a key that is not the certificate's, or a certificate that is no CA is a startup error.
- `EGRESS_VM_MAX_REQUEST_BYTES` (1073741824 = 1 GiB): request body cap on intercepted connections.
- `EGRESS_VM_GATE_MODE` (`off` in the binary; Helm and Compose `enforce`): Guard destination gate for VM traffic: `off`, `shadow` or `enforce` (below). `GUARD_URL` (https) must be set in `shadow` and `enforce`; `off` ignores it and builds no Guard client. When `NODE_ENV=production` and the mode is `off`, the process refuses to start unless `EGRESS_VM_GATE_ALLOW_OFF` is exactly `1` (any other value, including `true`, is not an opt-out).
- `EGRESS_VM_SYSTEM_ALLOWLIST` (empty): the only hosts root system traffic (`MAGNET-AGENT system`) may reach in `enforce`, in the same list format as `EGRESS_VM_ALLOWLIST`. It is parsed at startup in every mode, so a malformed value stops the proxy even in `off`; only `enforce` uses it. Empty in `enforce` logs a startup warning `egress.vm_system_allowlist_empty` and refuses all system traffic.
- `EGRESS_VM_REGISTRY_ALLOWLIST` (`registry.npmjs.org,registry.yarnpkg.com,crates.io,index.crates.io,static.crates.io,pypi.org,files.pythonhosted.org,proxy.golang.org,sum.golang.org`): the hosts a guest VM's no-credential `registries` connections (`MAGNET-AGENT <ulid> nocred`) may reach, in the same list format as `EGRESS_VM_ALLOWLIST`. Unset means this default; set to the empty string means none. See "Registries path".
- `EGRESS_IDLE_TIMEOUT_MS` (60000): on both listeners, a connection that does not deliver a complete request head within this time, including an idle keep-alive connection between requests, is closed.
- `EGRESS_READONLY_ALLOWLIST` (empty): comma-separated hosts (exact, case-insensitive) that tokenless GET/HEAD may reach.
- `EGRESS_PRIVATE_HOST_ALLOWLIST` (empty): comma-separated exact `host:port` entries allowed to resolve to private addresses (logged at startup as `egress.private_allowlist` when non-empty). It never applies to the guest-VM listener.
- `EGRESS_VM_PRIVATE_HOST_ALLOWLIST` (empty): comma-separated exact lower-case `host:port` entries (same format as `EGRESS_PRIVATE_HOST_ALLOWLIST`) that the guest-VM listener may reach even when they resolve to private addresses. A malformed value is a startup error; a non-empty value is logged at startup as `egress.vm_private_allowlist`. Matching is exact on host and port: no wildcard, no suffix, and no match on another name, port or the IP literal of the same address.
- `EGRESS_EXTRA_CA_CERTS` (unset): absolute path of a PEM file holding one or more CA certificates. Every upstream HTTPS client (token path, guest-VM plain requests and intercepted connections) trusts them in addition to the built-in web roots, never instead of them. Unset or blank keeps the built-in web roots only. It is a startup error, naming the variable, if the file is missing or unreadable, holds no certificate, or holds any PEM block that is not a certificate (a private key above all). Certificate contents are never logged. It does not affect the mTLS material (`EGRESS_TLS_*`) or the interception CA.
- `EGRESS_CONNECT_TIMEOUT_MS` (5000), `EGRESS_UPSTREAM_TIMEOUT_MS` (20000): connect and total upstream deadlines. Callers must set their own deadline strictly above this budget so the proxy (which knows the cause) answers first; connector-runner derives its `web_fetch` deadline as this value + 2 s and reads the same env name `EGRESS_UPSTREAM_TIMEOUT_MS`, so keep the two in sync when overriding.
- `EGRESS_MAX_RESPONSE_BYTES` (5242880): response body cap.
- `EGRESS_CRED_HOST_PINS` (empty): comma-separated `handle=host` pairs; a pinned credential may only be injected for that destination host. Malformed entries are a startup error.
- `VAULT_ADDR`, `VAULT_TOKEN` (unset): Vault KV v2; unset means every credential lookup fails closed (502). For interception the token needs read on `secret/data/users/*/creds/user.*` and `secret/data/users/*/hosts/*`.
- `EGRESS_TLS_*`: mTLS material for the gRPC server.
- `LOG_LEVEL` (info).

## Behaviour

- Absolute-form requests only: `CONNECT` → 405, relative target → 400.
- Tokenless: only GET/HEAD to allowlisted hosts, forwarded without credentials; anything else → 403 `token_missing`.
- Token-bearing: verified against the current key set (empty set → 403 `token_invalid`). Checks: signature/`aud`/`exp`, destination (scheme/host/port/method, segment-safe `path_prefix`, `..` and `%2e` traversal rejected), body hash for non-GET/HEAD, then the `jti` use count (consumed only after every other check passes; in-memory, per replica, bounded, fail closed when full).
- `Authorization`, `Proxy-Authorization`, `X-Execution-Token` and hop-by-hop headers are always removed. If `cred` is set it is read from Vault `secret/data/users/<uid>/creds/<handle>` (`{data:{data:{header,value,host?}}}`) and injected. Missing secret → 403 `credential_not_owned`; other Vault failures → 502 `credential_unavailable`. A use is already consumed in that case.
- Responses are streamed back; response headers containing the injected secret are dropped. Request bodies are buffered (max 10 MiB).
- Destinations must be public: loopback, private, link-local, unique-local, CGNAT, multicast, reserved and IPv4-mapped equivalents, `localhost` and `*.localhost` are refused with 403 `destination_private` before any upstream request. DNS answers are filtered by the same table at connect time (rebinding-safe), unless the exact `host:port` is in `EGRESS_PRIVATE_HOST_ALLOWLIST`.
- Upstream timeouts: connect timeout and total deadline → 504 `upstream_timeout`; a body still streaming at the deadline is aborted (the status is already sent, so the caller only sees a broken stream). Callers' own deadlines must stay strictly above `EGRESS_UPSTREAM_TIMEOUT_MS` so the proxy answers or aborts first (connector-runner uses it + 2 s). Responses over `EGRESS_MAX_RESPONSE_BYTES`: a larger `Content-Length` → 502 `response_too_large` before any body; a streamed body crossing the cap ends in a body error, never silent truncation.
- Redirects: only when the token carries `rd` (max 3, not allowed together with `cred`). The proxy follows same-host/port or http→https (80→443) redirects, re-checking the address filter on every hop, rewriting the method to GET on 303 and on 301/302 for non-GET/HEAD, never sending `Cookie` across hops, and setting `x-magnet-final-url`. Cross-host or over-limit redirects are returned unchanged. Without `rd`, redirects are not followed.
- Credential host pinning: for a handle in `EGRESS_CRED_HOST_PINS`, `dst.host` must equal the pin (case-insensitive) after token verification and before any Vault call, else 403 `credential_host_mismatch`. A record that carries `host` is pinned the same way, checked after reading it and before any upstream request.
- Tokenless requests also have `Cookie` removed; headers nominated by a `Connection` header are stripped in both directions.
- Deliberate bounds: request bodies are capped at 10 MiB (413 `body_too_large`). The replay cache holds a bounded number of live `jti`s (default 1,000,000); when full, new `jti`s are refused as `token_replayed` (fail closed). `path_prefix` matching is segment-safe: `/v1` matches `/v1` and `/v1/x` but not `/v10`; a prefix ending in `/` (e.g. `/v1/`) is a plain string prefix, so it matches `/v1/x` but not `/v1`; an empty prefix matches every path.
- Response bodies are not scrubbed of injected secrets (only headers are); upstreams that echo credentials in a body are out of scope.
- Credential handles allow `[A-Za-z0-9._-]` (max 128), excluding empty, `.` and `..`.
- 403 bodies are `{"reason": "<code>"}`.

## Guest-VM listener

- The listener accepts only mTLS, and there is no plaintext path. A peer certificate must chain to the `EGRESS_TLS_BUNDLE` trust bundle and its SPIFFE workload must be exactly `/computer-runtime`. This is checked after the handshake and before any preamble byte is read. Anything else, including a handshake not finished within 5 s, is closed with a warning `egress.vm_peer_refused` that names at most the workload, and with no Vault read. A client not speaking TLS gets no bytes back.
- Each connection starts with `MAGNET-VM 1 <vm_id>\r\n` or `MAGNET-VM 2 <vm_id> <user_id>\r\n` (`user_id` alphanumeric; max 80 bytes, within 5 s). A missing or invalid preamble is logged with reason `vm_preamble_invalid` and the connection is closed without an HTTP response. The host-side computer-runtime relay writes the line before any guest byte; a guest never does. `vm_id` is attribution only, never authorization. `user_id` selects whose credentials are injected. The line itself carries no proof: it is trusted only because the peer was authenticated as computer-runtime above. Version 1 names no user, so nothing is ever injected.
- `CONNECT host:443` only (other ports → 403 `port_not_allowed`). The host is normalized and checked against the deny/allow lists (403 `destination_denied` / `destination_not_allowed`). IP literals and every address of exactly one lookup must be public, and `localhost` names are refused (403 `destination_private`), unless the exact `host:port` is in `EGRESS_VM_PRIVATE_HOST_ALLOWLIST`; a listed target skips the address filter, still passes the port, deny/allow and Guard checks, and is dialed at the addresses of its one lookup. Only the checked addresses are dialed, under one `EGRESS_CONNECT_TIMEOUT_MS` deadline (502 `upstream_unreachable`, 504 `upstream_timeout`). Over the tunnel cap → 503 `tunnel_cap`. On success the proxy answers 200 and relays bytes both ways until either side closes or the tunnel idles; no TLS termination, no credentials, unless the CONNECT is intercepted (below). Each closed tunnel logs one `egress.tunnel_closed` line (host, port, bytes up/down, duration, cause).
- Plain requests: GET/HEAD only (403 `method_not_allowed`), absolute-form `http` on port 80 or `https` on 443 (403 `port_not_allowed`), same host policy, forwarded with `Cookie` stripping as tokenless requests and no redirect following. `EGRESS_UPSTREAM_TIMEOUT_MS` bounds only connect and response headers; the body has no total deadline and no default size cap, and ends in a body error if no chunk arrives within `EGRESS_VM_TUNNEL_IDLE_MS` (timer reset on every chunk). `EGRESS_VM_MAX_RESPONSE_BYTES`, when set, refuses a larger `Content-Length` with 502 `response_too_large` and aborts a streamed body that crosses it.
- Per-VM limits, keyed by the preamble `vm_id` (written by the host-side relay, so one key per VM): a tunnel or plain request over `EGRESS_VM_MAX_CONNS_PER_VM` → 503 `vm_connection_cap`; once the window total reaches `EGRESS_VM_DAILY_BYTES_PER_VM`, new tunnels and plain requests → 429 `vm_byte_budget`. A transfer that crosses the budget is cut: the tunnel is closed (`egress.tunnel_closed` cause `byte_budget`) and a plain body ends in a body error. A slot is held until the tunnel closes or the plain body ends, and released on every error path. Counters are in-memory per proxy process and reset on restart.
- Execution tokens are never verified and no credential is injected on this listener except on an intercepted connection; elsewhere inbound `Authorization`, `Proxy-Authorization` and `X-Execution-Token` headers are stripped. Userinfo in the request URL (`http://user:pass@host/`) is passed through by the HTTP client as `Authorization: Basic`; that is the VM's own data, not an injected credential. `EGRESS_PRIVATE_HOST_ALLOWLIST` does not apply; only `EGRESS_VM_PRIVATE_HOST_ALLOWLIST` opens private destinations, for plain requests as for CONNECT.

## Destination gate

`EGRESS_VM_GATE_MODE` decides what the Guard's answer does to a VM request. It runs after the port, shape and deny/allow checks.

- `off`: no egress check, nothing refused or cut. The proxy builds no Guard client and sends no report; the Guard reads silence as `off`.
- `shadow`: the Guard is asked off the connection's path and the answer is logged. Nothing is refused, delayed or cut.
- `enforce`: the proxy asks the Guard before it resolves or dials. A connection is never held open waiting on a human: it is refused at once and the agent retries after approval.

The proxy mode and the Guard's own `GATE_MODE` are separate settings, and `enforce` needs both. A proxy in `enforce` with a Guard not in `enforce` refuses with `gate_unavailable`, because the Guard answers a raise with `NOT_ENFORCING`. Taking the user's control lock into account is also the Guard's job in its own `enforce`.

Mode report: in `shadow` and `enforce` the proxy calls the Guard's `ReportEgressGateMode` RPC with the mode it runs (`shadow` or `enforce`, as parsed from `EGRESS_VM_GATE_MODE`). It reports once at startup and again every 10 s, over the same mTLS client identity as the other Guard calls. The Guard grants an exemption only while it holds an `enforce` report no older than 30 s, and reads silence (no report, or a last report older than 30 s) as `off`. Each report is bounded at 2 s. A failed report (Guard error, timeout, Guard down) logs a warning (`egress.gate_mode_report_failed` or `egress.gate_mode_report_timeout`) and is retried at the next tick; it never delays or refuses a request. In `off` the proxy sends nothing.

Answers in `enforce` (all refusals are 403):

- `CheckEgress` answers allow: the request passes. A normal allow is cached for 30 s per user, agent and host, so a new connection can pass for about 30 s after a grant ends. An allow with reason `user_control` (the user holds the agent's control lock and drives the same Chromium) is never cached, so a hand-back takes hold on the next connection; it logs an `egress.decision` line with `gate="enforce"` and `reason="user_control"` beside the request's own line.
- `CheckEgress` answers approval required: never cached. The proxy awaits `RaiseEgressApproval`, bounded like a check at 2 s and under the same cap of 32 in flight, and answers from its result. `RAISED` or `ALREADY_PENDING` → `approval_required`, a card exists. `NO_RUN` → `no_active_run`, no card exists and none is coming (background traffic between runs). `DENIED` → `approval_denied`: the user denied this host for this agent and run, so no new card is raised. A later run asks again, and an allowlist entry or run grant made later still lets the host through. `UNATTENDED` → `unattended_destination_not_allowed`: the agent's task is a routine nobody attends, so no card is raised, the agent should not wait, and the Guard appends `policy.destination_refused`. `ALLOWED` → the request passes. Each refused attempt sends one raise; the Guard keeps at most one pending card per agent, run and host.
- Anything else → `gate_unavailable`, fail closed: a timeout, a full check cap, an `UNSPECIFIED` answer, `NOT_FOUND` or any other Guard error, a failed raise, `NOT_ENFORCING`. A destination the Guard cannot name as an exact host (an IPv6 literal, for one) ends here too. The failure's code is logged on an `egress.decision` line with `gate="enforce"`.
- A connection with no agent line, or no user, → `no_agent_identity`, and the Guard is not asked.
- The `system` marker is never put to the Guard. It passes for `EGRESS_VM_SYSTEM_ALLOWLIST` hosts and is refused with `destination_not_allowed` for any other.
- A private literal or local name → `destination_private`, with no Guard call, so no card is raised for it.

Live connections in `enforce`: every CONNECT tunnel and intercepted connection with an agent identity is rechecked with a fresh `CheckEgress`, never the cache, every 30 s. It is cut when the Guard answers approval required (`egress.tunnel_closed` cause `grant_ended`), or after 2 failed rechecks in a row (cause `gate_unavailable`). A good recheck resets the count. Rechecks queue under their own cap of 32, for up to 2 s, so a burst cannot fail healthy tunnels or take the cap from new connections. `off` and `shadow` never recheck and never cut.

Turning it on:

- The flip needs the Guard and the proxy: `GATE_MODE=enforce` on the Guard and `EGRESS_VM_GATE_MODE=enforce` here. The worker follows the Guard.
- The proxy rolls before the new VM image. A new image against an old proxy feeds the identity line to HTTP parsing.
- Known limit: program traffic is not told apart from desktop traffic. A program started with `start_program` keeps the agent's identity during a user's control hold, and `CheckEgress` allows any host for it with reason `user_control`.

Known limits:

- A tunnel can outlive its grant by about 60 s: a tunnel admitted from a 30 s cached allow first rechecks 30 s later.
- Proxy-raised cards do not reach Slack or other channels; they appear in the web list. This fails closed: the connection stays refused until someone decides in the web list.
- The gated host is the CONNECT authority. An allowed site can still receive a bad upload. This is accepted.
- A plain GET/HEAD is gated once when it starts; its response body is not rechecked. System traffic is not rechecked.
- apt follows redirects, and each hop is a new request. If `deb.debian.org` or `deb.nodesource.com` redirects to a host not in `EGRESS_VM_SYSTEM_ALLOWLIST`, the hop is refused with `destination_not_allowed` and apt fails in `enforce`. The apt sources behind this note were read from `debian:trixie-slim` (Debian mirror and security, both `deb.debian.org`) and NodeSource's `deb.nodesource.com` (Release, Packages and `.deb` all answered 200 with no redirect), not from a built agent image, so confirm them on a built image before enforcing.

## Registries path

Dependency installs in the guest (exec and `run_job` with net `registries`) reach package registries through this path.

- The agent line is `MAGNET-AGENT <ulid> nocred`. An older proxy closes such a connection.
- Only `CONNECT` to port 443 of a host in `EGRESS_VM_REGISTRY_ALLOWLIST` is accepted; plain HTTP is refused.
- `EGRESS_VM_DENYLIST` still applies. The per-VM quota, the tunnel cap and the public-address check still apply.
- The connection is always TLS-intercepted. It is refused when no VM CA is configured.
- Per request: GET and HEAD only, with no body (a `Content-Length` above 0 or any `Transfer-Encoding` is refused). `Authorization`, `Cookie` and `Proxy-Authorization` are stripped and nothing is injected. Redirects are never followed.
- The Guard is not consulted, also for unattended runs.
- Reason codes: `registry_not_allowed`, `registry_unavailable`, `registry_body_not_allowed`.

Known limits:

- Only proxy-aware tools work.
- A redirect target must itself be on the list.
- `npm audit` POSTs are refused.

## TLS interception

Only hosts for which the VM's user has a secret are intercepted. Everything else stays an opaque tunnel.

- Decision: on a `CONNECT host:443`, after every check above passed (lists, public address, per-VM limits, tunnel cap), a caller with a `user_id` and a configured CA reads `secret/data/users/<uid>/hosts/<host>` (`{data:{data:{handle}}}`). Answers, present or missing, are cached for 30 s; errors are not. Missing → opaque tunnel. Present → intercepted. A Vault error, or an index entry not naming a `user.*` handle → 502 `credential_unavailable`, never a tunnel.
- Leaf: the proxy answers 200 and terminates TLS with a leaf whose only SAN is the host, valid for at most 24 h, signed by the configured CA, offering only ALPN `http/1.1`. Leaves are kept in memory (at most 1024) and replaced after 12 h. Only clients that trust the CA connect. The agent VM daemon installs it into the guest's system store, each agent user's NSS database (Chromium, Electron) and Chromium's managed policy; Firefox and Java are not covered.
- Requests: each HTTP/1.1 request is sent to `https://<host><path>` through the VM egress clients (public-address resolver, no redirect following). The request's own authority and `Host` are ignored; `CONNECT` inside the connection → 405. `Authorization`, `Proxy-Authorization`, `X-Execution-Token`, `Expect` and hop-by-hop headers (so upgrades too) are removed, `Cookie` is kept, then the record's header is injected. Redirects are returned unchanged. Response headers containing the secret value are dropped; bodies are not scrubbed.
- Credential: read from `secret/data/users/<uid>/creds/<handle>` after the `EGRESS_CRED_HOST_PINS` check, and reused for 5 s per user and handle (at most 1024 records in memory); missing records and Vault errors are not reused. Nothing tells the proxy about a revoked or replaced secret, so the old value can be injected for up to 5 s after the change. The record must carry `host` equal to the CONNECT host, and `EGRESS_CRED_HOST_PINS` must not name another, else 403 `credential_host_mismatch` before any upstream request. Missing record → 403 `credential_not_owned`; other Vault failures → 502 `credential_unavailable`.
- Limits: request bodies are streamed. A `Content-Length` over `EGRESS_VM_MAX_REQUEST_BYTES` → 413 `body_too_large` with nothing sent; a streamed body crossing it is cut and answers the same. Connect is bounded by `EGRESS_CONNECT_TIMEOUT_MS`; 504 `upstream_timeout` after `EGRESS_VM_TUNNEL_IDLE_MS` with neither a request chunk moving nor a response head (not `EGRESS_UPSTREAM_TIMEOUT_MS`: a long push would never fit). Response bodies follow the VM plain-request rules (`EGRESS_VM_MAX_RESPONSE_BYTES`, idle timer). The connection holds one per-VM slot and one tunnel permit until it closes, and request and response body bytes count against `EGRESS_VM_DAILY_BYTES_PER_VM`; a request once the budget is spent → 429 `vm_byte_budget`, and a transfer crossing it is cut.

### Secret routing

The host index (`secret/data/users/<uid>/hosts/<host>`) is read as either the old `{handle}` or the new `{routes}` list; each route has `handle`, `prefixes`, `agents` (empty = all agents), `unscoped_default` and `respect_existing_auth`. Roll the proxy first: it reads both shapes, so the writers can switch afterwards.

- Per request, in order: (1) agent gate: a route naming agents is eligible only for those agents; `system` and v1 callers get all-agents routes only; (2) the longest whole-segment prefix match, an agent-attached route beating an all-agents one on a tie; (3) the host default (a route with no prefixes, or `unscoped_default`), an agent-attached default beating an all-agents one; (4) otherwise nothing is injected and the client's headers, `Authorization` included, are forwarded. A `CONNECT` with no eligible route for the caller is an opaque tunnel.
- Path normalisation: only the path counts (query and fragment are cut); split on a literal `/`; empty segments are dropped; each segment is percent-decoded once; `%2F` and `%5C` never split a segment; a `.` or `..` segment disables prefix routes, so only a default can match. Case is exact, except that `github.com`, `api.github.com` and `uploads.github.com` fold ASCII case in both path and prefix.
- `respect_existing_auth`: when the selected route sets it and the client sent `Authorization`, that header is forwarded unchanged and nothing is injected (`cred_match` `client_auth`).
- Proxy-control headers (`Proxy-Authorization`, `X-Execution-Token`) and hop-by-hop headers are never forwarded, whichever route (or none) is selected.

## Decision log

Every request on either listener logs exactly one info line with target `egress.decision`: `decision` (`allow`/`refuse`), `reason` (the refusal code, or `ok`), `method`, `host`, `port`, `status`, `caller` (`service`/`vm`), `vm_id`, `cred` and `cred_match`. Each request on an intercepted connection logs its own line with `cred` set to the handle (`user.<name>`), never the value, in addition to the line for the CONNECT; `cred` is empty elsewhere. `cred_match` names the rule that chose it: `prefix`, `agent_default`, `host_default`, `client_auth` (the route kept the client's own `Authorization`) or `none` (no route selected, nothing injected); it is empty off intercepted requests. An intercepted connection logs no `egress.tunnel_closed` line; one cut by the gate logs `egress.gate_cut`. The destination gate adds `egress.decision` lines of its own, marked `gate`. Paths, queries, headers, tokens and secret values are never logged.

## Development rules

`NATIVE_DEVELOPMENT` (`true` or `1`, trimmed, any case; anything else or unset is off) turns the development rules on. On, the proxy needs `GUARD_URL` and refuses to start without it; it builds a Guard client whatever `EGRESS_VM_GATE_MODE` is and holds a `DevGate` in `VmConfig.dev_gate`. `DevGate::mode` asks `CheckDevEgress` per agent and host (`none`, `api_read_only`, `git_push_rule` or `refuse`), keeps an answer 30 s (at most 1024 entries) and never keeps an error; a caller without a user or agent, and a system caller, get `none` without a call. `DevGate::check_push` asks `CheckPush`, never caches, and maps a refusal to its reason code (an unknown reason is `push_unreadable`). A Guard error or timeout is `dev_gate_unavailable`. Off, nothing below applies and the gate is never asked.

What is checked (all refusals are 403 and come before any upstream I/O; a development refusal is never lifted by a `CheckEgress` allow, whether from an allowlist row, skip-all or `user_control`):

- Every VM CONNECT, after the port, list, per-VM and destination-gate checks and before the address lookup, asks `DevGate::mode` for the CONNECT host. A Guard error refuses with its code. `refuse` (an IP literal for a gated agent) → `dev_ip_literal` on every port. A plain GET/HEAD asks the same after the destination gate and is refused `dev_ip_literal` for `refuse`.
- `none` → exactly the tunnel or interception decision described above.
- `api_read_only` or `git_push_rule` on 443 → always intercepted, with the user's routes for the host when there are any and with none otherwise (nothing injected; the request passes with its own headers). Without a CA → `dev_gate_unavailable`, never a blind tunnel. Off 443, an `api_read_only` host → `use_connector`; a `git_push_rule` host passes as without the rules (only HTTPS pushes are in scope).
- `api_read_only`: GET and HEAD pass; any other method → `use_connector`, the body unread.
- An HTTPS request on an `api_read_only` or `git_push_rule` host carrying a method-override header → `use_connector`, whatever its method (GET and HEAD included). The refusal covers exactly three header names: `X-HTTP-Method-Override`, `X-HTTP-Method` and `X-Method-Override` (any case, any number of times, any value). It does not cover other spellings such as `X-Method` or underscore forms. It is refused, never stripped and forwarded. It does not cover the plain-HTTP absolute-form path (`vm_plain.rs`: GET and HEAD only, no credentials on that path): a request there is forwarded with its headers. With the rules off or mode `none` the header is forwarded as before.
- `git_push_rule` is closed by default. Only three things pass: GET and HEAD; a POST whose decoded, normalised path ends `/git-upload-pack` (a fetch); and a checked push. A push is a POST whose normalised path ends `/git-receive-pack`, or any request carrying the receive-pack request Content-Type. Any other request → `use_connector`; a path that cannot be read unambiguously → `push_unreadable`.
- A push with a `Content-Encoding` other than `identity` → `push_unreadable`. Otherwise the proxy reads the command list at the start of the body (at most 65536 bytes, at most 100 commands; push certificates, push options, a body ending inside the list, or any malformed line → `push_unreadable`). The wait for each body frame while it reads is bounded by `PUSH_READ_TIMEOUT` (30 s); passing it → `push_unreadable`. The whole read of the command list is also bounded by `PUSH_READ_TOTAL_TIMEOUT` (120 s), however the frames are spaced; passing it → `push_unreadable`. Every `push_unreadable` answer carries `Connection: close` and ends the connection, since the body may be unread. The ref updates go to `CheckPush` with the request path (query dropped, not decoded); a refusal answers its code, a Guard error `dev_gate_unavailable`. An allowed push is sent upstream with its path exactly as received and its body byte for byte: the bytes read are replayed, then the rest streams. They count once against `EGRESS_VM_MAX_REQUEST_BYTES` and the byte budget.
- The probe: git sends a body of just a flush packet (`0000`) before every push larger than 1 MiB. A push whose body is exactly that is forwarded without asking the Guard; a probe followed by more bytes → `push_unreadable`.
- A system caller (`MAGNET-AGENT system`) gets no route on any host: no stored credential is injected for root or the package installer, and a host with a secret is an opaque tunnel for it.
- The decision line carries only the reason code: never a ref, a path or a repository name.

What is not checked:

- Force pushes: a push gives no way to tell a force push from a fast-forward.
- Git hosts the Guard does not class as code hosts, SSH, and ports other than 443.
- A credential held inside the VM (an SSH key, a pasted token) reaches a code host over SSH or another port without these rules.

For a gated agent the proxy terminates TLS for every host the Guard classes as a code host, and that includes the host of any repository key the agent records on a plan. So an agent can make the proxy intercept a host it names. No credential is injected there, and the proxy's CA must be trusted in the VM for the connection to work.

`main.rs` drops the CA (`disable_interception`) whenever `VAULT_ADDR`/`VAULT_TOKEN` are unset. With the rules on and no Vault (or no CA), every gated code-host connection is refused `dev_gate_unavailable`, and startup logs a warning. This fails closed and stays so.

## Reason codes

`token_missing`, `token_invalid`, `token_expired`, `token_replayed`, `destination_mismatch`, `body_mismatch`, `credential_not_owned`, `credential_host_mismatch`, `destination_private`; VM listener: `destination_denied`, `destination_not_allowed`, `method_not_allowed`, `port_not_allowed`, `approval_required`, `approval_denied`, `no_active_run`, `unattended_destination_not_allowed`, `gate_unavailable`, `no_agent_identity`; development rules: `use_connector`, `push_no_plan`, `push_ref_not_allowed`, `push_base_branch`, `push_ref_delete`, `push_unreadable`, `dev_gate_unavailable`, `dev_ip_literal`, `push_not_gate_commit`; non-403: `upstream_timeout` (504), `upstream_unreachable` (502), `response_too_large` (502), `credential_unavailable` (502), `body_too_large` (413), `connect_not_supported` (405), `invalid_request_target` (400), `tunnel_cap` (503), `vm_connection_cap` (503), `vm_byte_budget` (429).

Tokens, secrets and the Vault token are never logged; only a hash of `jti` and the reason are.
