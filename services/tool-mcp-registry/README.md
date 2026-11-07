# tool-mcp-registry

`@magnet/tool-mcp-registry` registers catalogue tools, user HTTP/code/prompt tools and user remote MCP servers as immutable versions with a per-action risk class; lints descriptions for injection, introspects and pins MCP tool schemas, and requires re-approval on schema change (see the Tool & MCP Registry section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4070 and, when `DATABASE_URL` is set, gRPC on `GRPC_PORT` (4111). Commands: `pnpm --filter @magnet/tool-mcp-registry dev | test | lint | typecheck | build | start`.

## gRPC

Callers are checked by SPIFFE ID (`requireCaller`); peer auth and TLS are enforced unless `MAGNET_INSECURE_DEV_AUTH=1` is set (dev Compose and tests only).

### `registry.v1.ToolAdmin` (platform-api unless noted)

- `RegisterTool` — new user tool (`http`/`prompt`), version 1; kind `code` is `FailedPrecondition tool_kind_unsupported` (no executor yet; nothing stored). The description is linted (`lint.ts`: injection phrases, hidden characters, markup, role impersonation, length) and risk classes are validated against the schema's `actions` (`tool-schema.ts`); lint findings are `FailedPrecondition description_lint_failed` (nothing stored), schema/risk-class failures are `InvalidArgument`. New versions are approved on insert with `redteam_status = not_required`.
- `PublishToolVersion` — owner-only; appends the next immutable version (same validation); publishing to a `code` tool is `FailedPrecondition tool_kind_unsupported` before any write.
- `GetTool` — a version, or the latest when `version` is 0.
- `ListTools` — latest version of every catalogue and own tool; `page_size` default 50, max 100, keyset `page_token`.
- `RevokeConnectionTools` — caller **oauth-broker**. Marks every version of the user's tools bound to the OAuth connection `revoked`; returns the tool ids.
- `RegisterMcpServer`, `RefreshMcpServer`, `ApproveMcpServerChange` — currently all return `FAILED_PRECONDITION tool_kind_unsupported` before any introspection, read or write (no MCP executor yet). The behavior below is what they implement once enabled.
- `RegisterMcpServer` — introspects the server via connector-runner (`CONNECTOR_RUNNER_GRPC_URL`; unset → `Unavailable introspection_unavailable`), pins the tools with a `schema_hash` and creates approved tool versions (`redteam_status = not_required`) `mcp_<server ULID>_<sanitized name>`. `risk_classes` keys are `<tool>:<action>` or `<tool>` (action `call`); every tool needs a class.
- `RefreshMcpServer` — re-introspects. Identical `schema_hash` is a no-op; fresh tools are validated like register (sanitized-id collisions, description lint; failure changes nothing). A change saves the pending pin and sets `approval_status = pending_reapproval` in one transaction; existing approved versions (changed or unchanged tools) stay usable, tools removed from the server are revoked immediately, and new versions are NOT created yet, so refs to the not-yet-created new versions are `NOT_FOUND` until approval while existing approved refs keep resolving. A differing change while one is pending → `FAILED_PRECONDITION reapproval_pending`; the same hash as the pending pin returns unchanged.
- `ApproveMcpServerChange` — applies the pending schema: changed/new tools get a new version (classes required, so risk classes come from this call), unchanged tools keep their version, removed tools stay revoked. MCP versions are approved on insert with `redteam_status = not_required`.

### `guard.v1.ToolRisk` (policy-guard)

- `GetToolRisk` — risk class and allowed domains of one `<tool_id>@<version>:<action>`; `FAILED_PRECONDITION tool_version_not_approved` unless the version is `approved`; kinds `mcp` and `code` are `FAILED_PRECONDITION tool_kind_unsupported`.
- `GetToolRisks` — up to 64 refs in one SQL query; one result per ref in request order, each either `info` or a `LookupError` with a numeric gRPC code (`NOT_FOUND`, `FAILED_PRECONDITION`, `INVALID_ARGUMENT`).
