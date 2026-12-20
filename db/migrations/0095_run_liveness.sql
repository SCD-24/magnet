DROP FUNCTION IF EXISTS policy.run_is_live(text);

CREATE FUNCTION policy.run_is_live(p_run_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  SELECT EXISTS (
    SELECT 1 FROM runtime.task t
    WHERE t.run_id = p_run_id
      AND t.user_id = current_setting('app.user_id', true)
      AND t.status NOT IN ('done', 'failed', 'cancelled')
  )
$$;
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.run_is_live(text) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.run_is_live(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.run_is_live(text) TO policy_owner;
