-- Owning component: operational-store (schema tools; additive, idempotent).
-- Least-privilege role for tool-mcp-registry: it reads and writes the tool catalogue
-- (tools.tool, tools.tool_version), pins MCP servers (tools.mcp_server) and reads OAuth
-- connections (tools.oauth_connection). No DELETE: tool versions are immutable (0011) and
-- revocation is a status change. Every tenant_isolation policy continues to apply.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tool_registry_service') THEN
    CREATE ROLE tool_registry_service NOLOGIN;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA tools TO tool_registry_service;
GRANT SELECT, INSERT, UPDATE ON tools.tool, tools.tool_version, tools.mcp_server
  TO tool_registry_service;
GRANT SELECT ON tools.oauth_connection TO tool_registry_service;

-- Dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_tool_registry') THEN
    GRANT tool_registry_service TO magnet_tool_registry;
  END IF;
END
$$;
