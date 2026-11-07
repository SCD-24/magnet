-- Owning component: operational-store (schema tools; additive, idempotent).
-- tools.list_listed_servers_stale(p_listed_ids, p_revisions, p_limit) enumerates active listed
-- servers (listed_id IS NOT NULL, 0117) whose pinned listed_revision differs from the catalogue's
-- current revision, across tenants, for the registry's re-pin sweep. The catalogue lives in the
-- registry process, not in the database, so the caller passes it as two parallel arrays
-- (connector id, current revision); a server whose listed_id is not in the arrays is not returned.
-- mcp_server is FORCE RLS: the function relies on the mcp_server_due_lookup policy from 0120
-- (SELECT for tools_owner, only while current_user = 'tools_owner', i.e. inside SECURITY DEFINER
-- functions owned by tools_owner). EXECUTE only for tool_registry_service.
CREATE OR REPLACE FUNCTION tools.list_listed_servers_stale(
  p_listed_ids text[],
  p_revisions text[],
  p_limit integer
)
RETURNS TABLE (
  id text,
  owner_id public.ulid,
  listed_id text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, tools, public
AS $$
  SELECT s.id, s.owner_id, s.listed_id
  FROM tools.mcp_server s
  JOIN unnest(p_listed_ids, p_revisions) AS cur(listed_id, revision)
    ON cur.listed_id = s.listed_id
  WHERE s.status = 'active'
    AND s.listed_revision IS DISTINCT FROM cur.revision
  ORDER BY s.id
  LIMIT GREATEST(p_limit, 1)
$$;
ALTER FUNCTION tools.list_listed_servers_stale(text[], text[], integer) OWNER TO tools_owner;
REVOKE ALL ON FUNCTION tools.list_listed_servers_stale(text[], text[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tools.list_listed_servers_stale(text[], text[], integer) TO tool_registry_service;
