ALTER TABLE scheduling."trigger"
  ADD COLUMN IF NOT EXISTS goal_author text
    CHECK (goal_author IS NULL OR goal_author = 'user'
           OR goal_author ~ '^agent:[0-9A-HJKMNP-TV-Z]{26}$');
ALTER TABLE runtime.task
  ADD COLUMN IF NOT EXISTS goal_author text
    CHECK (goal_author IS NULL OR goal_author = 'user'
           OR goal_author ~ '^agent:[0-9A-HJKMNP-TV-Z]{26}$');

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
  run_id public.ulid,
  inherited_taint text[],
  unattended boolean,
  goal_author text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, scheduling
AS $$
  SELECT t.user_id, t.owner_agent_id, t.mode, t.definition_version, t.delegation_depth,
         t.goal, t.hop,
         CASE WHEN r.prompt_author LIKE 'agent:%' THEN r.prompt_author ELSE t.requested_by END,
         t.routine_id, t.run_id, t.inherited_taint, t.unattended, t.goal_author
  FROM runtime.task t
  LEFT JOIN scheduling.routine r ON r.id = t.routine_id
  WHERE t.id = p_task_id
$$;
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.task_principal(public.ulid) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.task_principal(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.task_principal(public.ulid) TO policy_owner;
