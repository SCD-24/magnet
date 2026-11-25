-- Owning component: operational-store (Policy Guard may read the user's original request of a run; additive, idempotent).
-- The Guard's intent judge needs what the user asked for, not the goal of whichever task is acting:
-- a woken or delegated task carries text an agent wrote. policy.run_request returns the goal of the
-- run's root task, and only when that task is a user request: its source event is the run id,
-- requested_by 'user', hop 0, no routine, no parent. A run started by a routine or woken by an
-- agent has no such task and reads NULL, as does a NULL run id, a task with no goal, or another
-- tenant's run. Same shape as policy.run_is_live (0095):
-- SECURITY DEFINER owned by runtime_owner, EXECUTE only for policy_owner. runtime_owner's
-- task_principal_lookup policy (0010) sees every tenant's tasks, so the function filters on
-- app.user_id itself. The Guard's role has no read on runtime.task columns beyond what it is granted.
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
