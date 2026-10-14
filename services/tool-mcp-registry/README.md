# tool-mcp-registry

`@magnet/tool-mcp-registry` registers catalogue tools, user HTTP/code/prompt tools and user remote MCP servers as immutable versions with a per-action risk class; lints descriptions for injection, introspects and pins MCP tool schemas, and requires re-approval on schema change (see the Tool & MCP Registry section of `docs/architecture/overview.md`). Currently a stub serving `GET /healthz` on port 4070. Commands: `pnpm --filter @magnet/tool-mcp-registry dev | test | lint | typecheck | build | start`.
