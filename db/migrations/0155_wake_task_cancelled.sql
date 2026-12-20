CREATE OR REPLACE FUNCTION computer.task_is_cancelled(p_task_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM runtime.task t WHERE t.id = p_task_id AND t.status = 'cancelled'
  )
$$;
ALTER FUNCTION computer.task_is_cancelled(text) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.task_is_cancelled(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.task_is_cancelled(text) TO computer_service;
