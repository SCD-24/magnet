DROP FUNCTION IF EXISTS policy.run_request(text);

CREATE FUNCTION policy.run_request(p_run_id text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  SELECT t.goal FROM runtime.task t
  WHERE t.run_id = p_run_id
    AND t.user_id = current_setting('app.user_id', true)
    AND t.source_event_id = p_run_id
    AND t.requested_by = 'user'
    AND t.hop = 0
    AND t.routine_id IS NULL
    AND t.parent_task_id IS NULL
  ORDER BY t.id
  LIMIT 1
$$;
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.run_request(text) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.run_request(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.run_request(text) TO policy_owner;
