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
