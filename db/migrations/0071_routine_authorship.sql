-- Owning component: operational-store (routine authorship; additive, idempotent).
-- Agents can now author routines through the routines tool. A routine prompt written by an
-- agent is not the user's own intent, so scheduling.routine records who wrote the prompt and
-- policy.task_principal reports the tasks such a routine spawns as requested_by 'agent:<id>'
-- (the guard's goal_trusted() then treats the goal as untrusted data). A user edit of the
-- prompt resets the author to 'user' (platform-api).
ALTER TABLE scheduling.routine
  ADD COLUMN IF NOT EXISTS prompt_author text NOT NULL DEFAULT 'user'
    CHECK (prompt_author = 'user' OR prompt_author ~ '^agent:[0-9A-HJKMNP-TV-Z]{26}$');

-- Idempotency key for agent-created routines: a retried create returns the same routine.
ALTER TABLE scheduling.routine ADD COLUMN IF NOT EXISTS created_request_id public.ulid;
CREATE UNIQUE INDEX IF NOT EXISTS routine_created_request_idx
  ON scheduling.routine (user_id, created_request_id) WHERE created_request_id IS NOT NULL;

-- Role the agent-worker uses to manage its own agent's routines. The tenant_isolation policy of
-- 0029 applies to every role, so RLS admits it exactly as it admits platform_api_routines.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_worker_routines') THEN
    CREATE ROLE agent_worker_routines NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'agent_worker_routines', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT agent_worker_routines TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA scheduling, registry TO agent_worker_routines;
GRANT SELECT (id, owner_id) ON registry.agent TO agent_worker_routines;
GRANT SELECT, INSERT, UPDATE, DELETE ON scheduling.routine TO agent_worker_routines;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_agent_worker') THEN
    GRANT agent_worker_routines TO magnet_agent_worker;
  END IF;
END
$$;

-- task_principal (SECURITY DEFINER, owned by runtime_owner) reads the routine that spawned the
-- task before app.user_id is known. Same shape as task_principal_lookup in 0010: SELECT only,
-- and only while current_user is runtime_owner (inside that function or an explicit SET ROLE).
GRANT USAGE ON SCHEMA scheduling TO runtime_owner;
GRANT SELECT (id, prompt_author) ON scheduling.routine TO runtime_owner;
DROP POLICY IF EXISTS task_principal_lookup ON scheduling.routine;
CREATE POLICY task_principal_lookup ON scheduling.routine
  FOR SELECT TO runtime_owner USING (current_user = 'runtime_owner');

-- Recreated as in 0044 (same signature, SECURITY DEFINER owned by runtime_owner, EXECUTE only
-- for policy_owner); requested_by is the routine's prompt_author when an agent wrote it.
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
SET search_path = pg_catalog, runtime, scheduling
AS $$
  SELECT t.user_id, t.owner_agent_id, t.mode, t.definition_version, t.delegation_depth,
         t.goal, t.hop,
         CASE WHEN r.prompt_author LIKE 'agent:%' THEN r.prompt_author ELSE t.requested_by END,
         t.routine_id
  FROM runtime.task t
  LEFT JOIN scheduling.routine r ON r.id = t.routine_id
  WHERE t.id = p_task_id
$$;
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.task_principal(public.ulid) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.task_principal(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.task_principal(public.ulid) TO policy_owner;
