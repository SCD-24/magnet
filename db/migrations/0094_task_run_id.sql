-- Owning component: operational-store (runtime.task run id; additive, idempotent).
-- A run is everything that follows one user message or one routine firing. runtime.task.run_id
-- names it: the agent-runtime and the task scheduler set it on every new task (a fresh id at the
-- root, the parent's value on a wake, delegation or resume). Tasks created before this column
-- stay NULL, and readers treat NULL as no run. It is not correlation_id, which drives the hop
-- budget, the wake cap and the dropped-message grouping.
-- policy.task_principal also returns run_id. The return type changes, so the function is dropped
-- and recreated as in 0071 (same signature, SECURITY DEFINER owned by runtime_owner, EXECUTE only
-- for policy_owner). The Guard selects its columns by name, so its query keeps working.
ALTER TABLE runtime.task ADD COLUMN IF NOT EXISTS run_id public.ulid;

DROP FUNCTION IF EXISTS policy.task_principal(public.ulid);

CREATE FUNCTION policy.task_principal(p_task_id public.ulid)
RETURNS TABLE (
  user_id public.ulid,
  owner_agent_id public.ulid,
  mode text,
  definition_version int,
  delegation_depth int,
  goal text,
  hop int,
  requested_by text,
  routine_id public.ulid,
  run_id public.ulid
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, scheduling
AS $$
  SELECT t.user_id, t.owner_agent_id, t.mode, t.definition_version, t.delegation_depth,
         t.goal, t.hop,
         CASE WHEN r.prompt_author LIKE 'agent:%' THEN r.prompt_author ELSE t.requested_by END,
         t.routine_id, t.run_id
  FROM runtime.task t
  LEFT JOIN scheduling.routine r ON r.id = t.routine_id
  WHERE t.id = p_task_id
$$;
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.task_principal(public.ulid) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.task_principal(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.task_principal(public.ulid) TO policy_owner;

-- policy.run_is_live (0095) filters on run_id; tasks without a run are never looked up.
CREATE INDEX IF NOT EXISTS task_run_id_idx
  ON runtime.task (run_id)
  WHERE run_id IS NOT NULL;
