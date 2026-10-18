-- Owning component: policy-engine (intent judge input; idempotent).
-- The guard now sends the task's goal to the intent judge (guard.v1.IntentJudge, #231), and
-- must know whether that goal is trusted: a goal typed by the user (hop 0) or set on a routine
-- is the user's own intent; a goal written by another agent's message (hop > 0, or
-- requested_by = 'agent:<id>') is untrusted data. task_principal therefore also returns the
-- goal, the hop and the origin (requested_by, routine_id). The return type changes, so the
-- function is dropped and recreated; owner, grants and search_path are exactly as in 0010
-- (SECURITY DEFINER owned by runtime_owner, EXECUTE only for policy_owner). runtime_owner
-- still cannot create objects in schema policy: CREATE is granted only for the ownership
-- change and revoked straight after.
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
  routine_id public.ulid
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  SELECT t.user_id, t.owner_agent_id, t.mode, t.definition_version, t.delegation_depth,
         t.goal, t.hop, t.requested_by, t.routine_id
  FROM runtime.task t WHERE t.id = p_task_id
$$;
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.task_principal(public.ulid) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.task_principal(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.task_principal(public.ulid) TO policy_owner;
