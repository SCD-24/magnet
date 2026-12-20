DROP FUNCTION IF EXISTS policy.routine_grant_facts(text);

CREATE FUNCTION policy.routine_grant_facts(p_routine_id text)
RETURNS TABLE (
  agent_id text,
  kind text,
  event_filter jsonb,
  prompt text,
  now_s bigint,
  has_grant boolean,
  spec_hash text,
  created_at bigint,
  expires_at bigint,
  commands jsonb,
  hosts jsonb,
  limits jsonb,
  revoked_at bigint
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, scheduling, pg_temp
AS $$
  SELECT r.agent_id::text, r.kind, r.event_filter, r.prompt,
         floor(extract(epoch FROM clock_timestamp()))::bigint,
         g.id IS NOT NULL, g.spec_hash, g.created_at, g.expires_at, g.commands, g.hosts, g.limits,
         g.revoked_at
  FROM scheduling.routine r
  LEFT JOIN LATERAL (
    SELECT x.* FROM scheduling.routine_grant x
    WHERE x.routine_id = r.id AND x.user_id = r.user_id
    ORDER BY (x.revoked_at IS NULL) DESC, x.id DESC
    LIMIT 1
  ) g ON true
  WHERE r.id::text = p_routine_id
    AND r.user_id = current_setting('app.user_id', true)
$$;
GRANT CREATE ON SCHEMA policy TO scheduling_owner;
ALTER FUNCTION policy.routine_grant_facts(text) OWNER TO scheduling_owner;
REVOKE CREATE ON SCHEMA policy FROM scheduling_owner;
REVOKE EXECUTE ON FUNCTION policy.routine_grant_facts(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.routine_grant_facts(text) TO policy_owner;
