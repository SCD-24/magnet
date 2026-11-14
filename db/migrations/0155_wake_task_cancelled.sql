-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- wake_when v0: a Stop of the task that registered a wake drops the wake. The runtime asks whether
-- that task was cancelled, and gets only this one answer: computer_service gets no read of tasks.
-- Like agent_has_unfinished_task (0102) it reads runtime.task as computer_owner, which holds
-- SELECT (id) (0090) and SELECT (status) (0102); rows stay filtered by runtime.task's own
-- tenant_isolation on app.user_id, so a task of another tenant reads as not cancelled.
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
