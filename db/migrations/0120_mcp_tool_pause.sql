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
