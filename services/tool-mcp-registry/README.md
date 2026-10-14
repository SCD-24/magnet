# tool-mcp-registry

`@magnet/tool-mcp-registry` registers catalogue tools, user HTTP/code/prompt tools and user remote MCP servers as immutable versions with a per-action risk class; lints descriptions for injection, introspects and pins MCP tool schemas, and requires re-approval on schema change (see the Tool & MCP Registry section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4070 and, when `DATABASE_URL` is set, gRPC on `GRPC_PORT` (4111). Commands: `pnpm --filter @magnet/tool-mcp-registry dev | test | lint | typecheck | build | start`.

## gRPC

Callers are checked by SPIFFE ID (`requireCaller`; a no-op without TLS outside production).

### `registry.v1.ToolAdmin` (platform-api unless noted)

- `RegisterTool` — new user tool (`http`/`code`/`prompt`), version 1. The description is linted (`lint.ts`: injection phrases, hidden characters, markup, role impersonation, length) and risk classes are validated against the schema's `actions` (`tool-schema.ts`); failures are `InvalidArgument`. New versions start `pending_approval` / red-team `pending`.
- `PublishToolVersion` — owner-only; appends the next immutable version (same validation).
- `GetTool` — a version, or the latest when `version` is 0.
- `ListTools` — latest version of every catalogue and own tool; `page_size` default 50, max 100, keyset `page_token`.
- `RecordRedteamResult` — caller **evals-analytics**. A pass approves a `pending_approval` version; a failure un-approves an approved one. Empty `user_id` targets catalogue rows (updatable from any user context because the RLS policy has no `WITH CHECK`).
- `RevokeConnectionTools` — caller **oauth-broker**. Marks every version of the user's tools bound to the OAuth connection `revoked`; returns the tool ids.
- `RegisterMcpServer` — introspects the server via connector-runner (`CONNECTOR_RUNNER_GRPC_URL`; unset → `Unavailable introspection_unavailable`), pins the tools with a `schema_hash` and creates approved tool versions `mcp_<server ULID>_<sanitized name>`. `risk_classes` keys are `<tool>:<action>` or `<tool>` (action `call`); every tool needs a class.
- `RefreshMcpServer` — re-introspects. Identical `schema_hash` is a no-op; a change sets `approval_status = pending_reapproval` and moves the server's tools to `pending_approval`.
- `ApproveMcpServerChange` — applies the pending schema: changed tools get a new version (classes required), unchanged tools are re-approved, removed tools are revoked.

### `guard.v1.ToolRisk` (policy-guard)

- `GetToolRisk` — risk class and allowed domains of one `<tool_id>@<version>:<action>`; `FAILED_PRECONDITION` unless the version is `approved` and has passed red-team.
- `GetToolRisks` — up to 64 refs in one SQL query; one result per ref in request order, each either `info` or a `LookupError` with a numeric gRPC code (`NOT_FOUND`, `FAILED_PRECONDITION`, `INVALID_ARGUMENT`).
