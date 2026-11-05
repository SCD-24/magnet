-- Owning component: policy-engine (destination gate facts; additive, idempotent).
-- Two read-only answers the Policy Guard needs and cannot read itself, as with
-- policy.task_principal (0094) and policy.run_is_live (0095): SECURITY DEFINER, EXECUTE only for
-- policy_owner, nothing else widened. Nothing calls them while the gate is off.
-- 1. policy.agent_open_run: the agent's most recent unfinished task that has a run. Owned by
--    runtime_owner, whose task_principal_lookup policy (0010) sees every tenant's tasks, so it
--    filters on app.user_id itself. A task without a run is not a candidate.
-- 2. policy.has_private_data_tool: whether any of the given tool ids can reach private data. A
--    tool is public only when its catalogue row says so: kind builtin, and every version has
--    only read actions and names only outside domains (no internal: destination). A connector
--    (any other kind), an unknown id, or a tool without a version counts as private. Owned by
--    tools_owner under its forced row-level security, so it sees global tools and the caller's.
DROP FUNCTION IF EXISTS policy.agent_open_run(text);

CREATE FUNCTION policy.agent_open_run(p_agent_id text)
RETURNS TABLE (task_id text, run_id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  SELECT t.id::text, t.run_id::text
  FROM runtime.task t
  WHERE t.owner_agent_id = p_agent_id
    AND t.user_id = current_setting('app.user_id', true)
    AND t.run_id IS NOT NULL
    AND t.status NOT IN ('done', 'failed', 'cancelled')
  ORDER BY t.id DESC
  LIMIT 1
$$;
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.agent_open_run(text) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.agent_open_run(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.agent_open_run(text) TO policy_owner;

DROP FUNCTION IF EXISTS policy.has_private_data_tool(text[]);

CREATE FUNCTION policy.has_private_data_tool(p_tool_ids text[])
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, tools
AS $$
  SELECT EXISTS (
    SELECT 1 FROM unnest(p_tool_ids) AS g(tool_id)
    WHERE NOT EXISTS (
        SELECT 1 FROM tools.tool t WHERE t.id = g.tool_id AND t.kind = 'builtin')
      OR NOT EXISTS (SELECT 1 FROM tools.tool_version v WHERE v.tool_id = g.tool_id)
      OR EXISTS (
        SELECT 1 FROM tools.tool_version v
        WHERE v.tool_id = g.tool_id AND NOT (
          jsonb_typeof(v.risk_classes) = 'object'
          AND jsonb_typeof(v.schema -> 'allowed_domains') = 'array'
          AND jsonb_array_length(v.schema -> 'allowed_domains') > 0
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_each_text(v.risk_classes) AS r WHERE r.value <> 'read')
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(v.schema -> 'allowed_domains') AS d(domain)
            WHERE d.domain LIKE 'internal:%'))
      )
  )
$$;
GRANT CREATE ON SCHEMA policy TO tools_owner;
ALTER FUNCTION policy.has_private_data_tool(text[]) OWNER TO tools_owner;
REVOKE CREATE ON SCHEMA policy FROM tools_owner;
REVOKE EXECUTE ON FUNCTION policy.has_private_data_tool(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.has_private_data_tool(text[]) TO policy_owner;
