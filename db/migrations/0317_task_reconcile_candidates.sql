-- Owning component: operational-store (read-only lister for agent-runtime's task reconciler; additive, idempotent).
-- Refs #1476. agent-runtime's reconciler (services/agent-runtime/src/task-reconcile.ts) looks for
-- unfinished task rows whose Temporal workflow has ended without closing them. It has to find those
-- rows across tenants before any app.user_id is known, and runtime.task is FORCE RLS keyed on
-- app.user_id. As runtime.work_item_purge_users (0285) and policy.sweep_users (0151) do, this is a
-- SECURITY DEFINER function owned by runtime_owner: its read is admitted by task_principal_lookup
-- (0010: SELECT for runtime_owner while current_user = 'runtime_owner', which holds only inside
-- such a function), so no new policy and no new grant on any table.
-- 1. runtime.task_reconcile_candidates(p_before, p_limit, p_after): id, user_id and workflow_id of
--    tasks with a workflow whose status is one of the five unfinished ones, for ids below
--    p_before (a ULID starts with its creation time, so "older than the grace period") and above
--    p_after (NULL: from the first), oldest first, at most p_limit (capped at 500). A NULL
--    p_before lists nothing. It WRITES nothing and returns no goal, status text or user data.
--    EXECUTE for runtime_service (and the owner) only. The caller then reads and closes each task
--    in that task's own tenant transaction (app.user_id set), under tenant_isolation.
-- 2. A partial index on id for those statuses, so the lister does not scan every task.
-- Locks: CREATE INDEX (not CONCURRENTLY: the migrator runs each file in a transaction) takes a SHARE
-- lock on runtime.task: it blocks writes (not reads) for the WHOLE build, and the build reads the
-- whole table even though the index is partial (only its result is small). lock_timeout bounds only the
-- wait for the lock (on a timeout the transaction rolls back and the next migrate run retries); writers
-- queue behind that wait too. Check the row count of runtime.task before deploy and, if it is large,
-- apply this in a low-traffic window.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS task_unfinished_id_idx ON runtime.task (id)
  WHERE workflow_id IS NOT NULL
    AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_control',
      'awaiting_delegations');

CREATE OR REPLACE FUNCTION runtime.task_reconcile_candidates(
  p_before public.ulid, p_limit integer, p_after public.ulid)
RETURNS TABLE (id public.ulid, user_id public.ulid, workflow_id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  SELECT t.id, t.user_id, t.workflow_id FROM runtime.task t
  WHERE p_before IS NOT NULL
    AND t.id < p_before
    AND (p_after IS NULL OR t.id > p_after)
    AND t.workflow_id IS NOT NULL
    AND t.status IN ('queued', 'running', 'awaiting_approval', 'awaiting_control',
      'awaiting_delegations')
  ORDER BY t.id
  LIMIT least(greatest(coalesce(p_limit, 1), 1), 500)
$$;
ALTER FUNCTION runtime.task_reconcile_candidates(public.ulid, integer, public.ulid)
  OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.task_reconcile_candidates(public.ulid, integer, public.ulid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.task_reconcile_candidates(public.ulid, integer, public.ulid)
  TO runtime_service;
