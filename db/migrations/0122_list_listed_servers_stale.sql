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
