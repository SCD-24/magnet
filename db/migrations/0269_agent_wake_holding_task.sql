CREATE OR REPLACE FUNCTION computer.agent_wake_holding_task(p_agent_id text)
RETURNS TABLE (id public.ulid, status text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT t.id, t.status FROM runtime.task t
  WHERE t.owner_agent_id = p_agent_id AND t.status IN ('queued', 'running')
  ORDER BY (t.status = 'running') DESC, t.id
  LIMIT 1
$$;
ALTER FUNCTION computer.agent_wake_holding_task(text) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.agent_wake_holding_task(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.agent_wake_holding_task(text) TO computer_service;
