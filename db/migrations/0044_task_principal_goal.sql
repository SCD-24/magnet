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
