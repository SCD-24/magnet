-- Owning component: policy-engine (destination gate run liveness; additive, idempotent).
-- policy.run_is_live: whether the calling tenant's run still has an unfinished task. A run grant
-- only counts while this is true. The Guard's role has no read on runtime.task.run_id or status,
-- so it gets this one answer instead of the columns, as with policy.task_principal (0094):
-- SECURITY DEFINER owned by runtime_owner, EXECUTE only for policy_owner. runtime_owner's
-- task_principal_lookup policy (0010) sees every tenant's tasks, so the function filters on
-- app.user_id itself. done, failed and cancelled are the terminal statuses. A task with a NULL
-- status is not counted as unfinished (every task writer sets one), and a NULL run id matches
-- nothing, so neither is ever live.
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
