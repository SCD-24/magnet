-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Which task is holding an agent's due wakes: one queued or running task of the agent, a running
-- one first and the lowest id among equals, or no row. A task waiting on an approval, on control or
-- on delegations does not count here; agent_has_unfinished_task (0102) still counts it.
-- computer_service gets this one answer and no read of tasks. Like task_is_cancelled (0155) it
-- reads runtime.task as computer_owner, which holds SELECT (id, owner_agent_id) (0090) and
-- SELECT (status) (0102); rows stay filtered by runtime.task's own tenant_isolation on
-- app.user_id, so a task of another tenant, or any task without app.user_id, is no row. The
-- partial index task_owner_unfinished_idx (0102) covers these two statuses.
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
