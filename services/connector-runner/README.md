# connector-runner

`@magnet/connector-runner` is a separate, untrusted TypeScript service outside every agent VM that runs first-party and vetted MCP connectors, user HTTP tools and calls to user-registered remote MCP servers. It executes only actions forwarded by the Policy Guard with a valid Execution Token, holds no secrets (every outbound call goes through the Egress Proxy), performs MCP tools/list introspection for the Tool & MCP Registry, and tags its outputs untrusted (see the Connector Runner section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4100 and the gRPC `Executor` service.

## HTTP connector

`src/connectors/http.ts` is the generic HTTP connector. For each execution it requests exactly the signed destination URL through the Egress Proxy (absolute-form, `X-Execution-Token`) using the signed `method` (`GET` or `POST`; anything else is `InvalidArgument`). For `POST` the raw argument bytes are sent unchanged as the body with `content-type: application/json`, so they match the Guard's body hash.

- Egress proxy `403 {"reason":"<code>"}` → `PermissionDenied` `egress_<code>` (unparseable → `egress_denied`).
- The request passes `maxBytes` 16 MiB (above the proxy's own cap). Oversized → `ResourceExhausted` `egress_response_too_large`; timeout or a transfer aborted after headers → `DeadlineExceeded` `egress_timeout`.
- Proxy connection failure → `Unavailable` `egress_unavailable`.
- Any other response → `{status, body}` where `body` is untrusted UTF-8 text.

## Response size cap

`egressFetch` streams the proxied body and takes `maxBytes` (default 2 MiB). When the cap is crossed the request is aborted and the promise rejects with `ResponseTooLargeError` (`reason: 'response_too_large'`). A request that exceeds the idle `timeoutMs` (default 30 s) rejects with `EgressTimeoutError` (`reason: 'timeout'`). A response stream that breaks after the headers arrived rejects with `EgressAbortedError` (`reason: 'aborted'`). The generic HTTP connector passes its own large `maxBytes` and keeps throwing `PermissionDenied` on egress 403.

## web_fetch and web_search connectors

The registry is keyed by tool id: each `HTTP_TOOL_IDS` entry → HTTP connector, `web_fetch` → always, `web_search` → only when `WEB_SEARCH_PROVIDER` is set. An unregistered tool id (e.g. `web_search` with the provider unset) is `FailedPrecondition` `no_connector`.

**Expected failures are successful results, not gRPC errors**, so the model sees them. Only malformed requests throw `InvalidArgument`. An egress refusal (403, or 502/504 from the proxy, with a JSON body `{"reason":"<code>"}`), a timeout, an aborted transfer or an oversized body → `{error:"<reason>"}` (e.g. `destination_private`, `upstream_timeout`, `timeout`, `response_too_large`). A site's own 403 (no JSON `reason`) is `{status:403, text}`. Only a connect failure (no response at all) throws `Unavailable`.

- `web_fetch` (`src/connectors/web-fetch.ts`): `destination` must equal `arguments.url` (http/https). Sends `GET` with an `accept` list and `user-agent: MagnetBot/1`. On 2xx with an allowed text type (HTML, XHTML, plain, markdown, CSV, JSON, XML, RSS/Atom) it decodes the charset, converts HTML to text (no script/style/noscript/svg, links as `text (url)`), and returns `{url, final_url, status, content_type, title, offset, next_offset, total_chars, text}` (`text` last so a truncated result keeps the paging fields); `final_url` is the proxy's `x-magnet-final-url` header, else the request URL, and is the base for relative links. Args `offset` (default 0) and `max_chars` (default 6000, max 8000) are an upper bound on the window; the connector trims `text` so the whole serialised result, after the worker's `& < >` escaping, fits the worker's 8000-char cap (with a small margin), so a window can be shorter than `max_chars`. `next_offset` is `offset` plus the source characters actually returned (never splitting a surrogate pair) and `null` only at the end, so paging never skips text. Other types → `{status, content_type, error:"unsupported_content_type"}`; 3xx → `{status, redirect_to}`; 4xx/5xx → `{status, text}` (first 2000 chars). The egress proxy follows redirects within its budget; a leftover 3xx is returned as `redirect_to` (resolved against `final_url`). HTML conversion is a linear single-pass tokenizer.
- `web_search` (`src/connectors/web-search.ts`, providers in `src/connectors/search/`): args `{query, count?}`; the destination host must equal `provider.host` (`api.search.brave.com` for Brave), else `InvalidArgument`. The connector sends no key; egress injects it by credential. Result `{query, results:[{title, url, snippet}]}` with at most 10 results and snippets capped at 300 chars; non-2xx upstream → `{error:"upstream_<status>", status}`.

## Configuration

- `HTTP_TOOL_IDS` — comma-separated tool_ids served by the HTTP connector (default `http`).
- `WEB_SEARCH_PROVIDER` — `brave`, or unset/empty to leave `web_search` unregistered; any other value is a config error.
- `EGRESS_PROXY_URL`, `PORT`, `GRPC_PORT`, `GRPC_TLS_*`, `LOG_LEVEL`. Commands: `pnpm --filter @magnet/connector-runner dev | test | lint | typecheck | build | start`.
