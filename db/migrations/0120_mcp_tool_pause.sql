-- Owning component: operational-store (schema tools; additive, idempotent).
-- 1. tools.tool_version.status gains 'paused' next to the values 0011 allows.
-- 2. tools.mcp_server.last_refreshed_at records the last successful tools/list refresh; NULL = never.
-- 3. tools.list_mcp_servers_due(p_due_before, p_limit) enumerates active custom (not listed, so
--    listed_id IS NULL, 0117) MCP servers whose last refresh is missing or older than p_due_before,
--    across tenants, for the registry's refresh sweep. mcp_server is FORCE RLS, so even its owner is
--    filtered by tenant_isolation; mcp_server_due_lookup lets tools_owner SELECT only, and only while
--    current_user = 'tools_owner', which holds inside SECURITY DEFINER functions owned by
--    tools_owner (or an explicit SET ROLE), never in an ordinary tenant session. EXECUTE only for
--    tool_registry_service.
ALTER TABLE tools.tool_version DROP CONSTRAINT IF EXISTS tool_version_status_check;
ALTER TABLE tools.tool_version ADD CONSTRAINT tool_version_status_check
  CHECK (status IN ('approved', 'pending_approval', 'revoked', 'paused'));

ALTER TABLE tools.mcp_server ADD COLUMN IF NOT EXISTS last_refreshed_at timestamptz;

DROP POLICY IF EXISTS mcp_server_due_lookup ON tools.mcp_server;
CREATE POLICY mcp_server_due_lookup ON tools.mcp_server
  FOR SELECT TO tools_owner USING (current_user = 'tools_owner');

CREATE OR REPLACE FUNCTION tools.list_mcp_servers_due(p_due_before timestamptz, p_limit integer)
RETURNS TABLE (
  id text,
  owner_id public.ulid,
  url text,
  credential_handle text,
  last_refreshed_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, tools, public
AS $$
  SELECT s.id, s.owner_id, s.url, s.credential_handle, s.last_refreshed_at
  FROM tools.mcp_server s
  WHERE s.status = 'active'
    AND s.listed_id IS NULL
    AND (s.last_refreshed_at IS NULL OR s.last_refreshed_at < p_due_before)
  ORDER BY s.last_refreshed_at NULLS FIRST, s.id
  LIMIT GREATEST(p_limit, 1)
$$;
ALTER FUNCTION tools.list_mcp_servers_due(timestamptz, integer) OWNER TO tools_owner;
REVOKE ALL ON FUNCTION tools.list_mcp_servers_due(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tools.list_mcp_servers_due(timestamptz, integer) TO tool_registry_service;
