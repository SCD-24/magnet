# connector-runner

`@magnet/connector-runner` is a separate, untrusted TypeScript service outside every agent VM that runs first-party and vetted MCP connectors, user HTTP tools and calls to user-registered remote MCP servers. It executes only actions forwarded by the Policy Guard with a valid Execution Token, holds no secrets (every outbound call goes through the Egress Proxy), performs MCP tools/list introspection for the Tool & MCP Registry, and tags its outputs untrusted (see the Connector Runner section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4100 and the gRPC `Executor` service.

## HTTP connector

`src/connectors/http.ts` is the generic HTTP connector. For each execution it requests exactly the signed destination URL through the Egress Proxy (absolute-form, `X-Execution-Token`) using the signed `method` (`GET` or `POST`; anything else is `InvalidArgument`). For `POST` the raw argument bytes are sent unchanged as the body with `content-type: application/json`, so they match the Guard's body hash.

- Egress proxy `403 {"reason":"<code>"}` → `PermissionDenied` `egress_<code>` (unparseable → `egress_denied`).
- Proxy connection failure → `Unavailable` `egress_unavailable`.
- Any other response → `{status, body}` where `body` is untrusted UTF-8 text.

## Configuration

- `HTTP_TOOL_IDS` — comma-separated tool_ids served by the HTTP connector (default `http`).
- `EGRESS_PROXY_URL`, `PORT`, `GRPC_PORT`, `GRPC_TLS_*`, `LOG_LEVEL`. Commands: `pnpm --filter @magnet/connector-runner dev | test | lint | typecheck | build | start`.
