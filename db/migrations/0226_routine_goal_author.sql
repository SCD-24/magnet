-- Owning component: operational-store (who wrote the goal a routine task carries; additive, idempotent).
-- Refs #897. scheduling.routine.prompt_author (0071) already records who wrote a routine's prompt,
-- and policy.task_principal reports requested_by 'agent:<id>' for the tasks of an agent-authored
-- routine. That read happens when the Guard decides, not when the task fires, so it can disagree
-- with the goal the task actually carries: a user edit between the fire and the decision, or the
-- 60 s lag of the trigger sync (the goal is the prompt as of the last sync), made agent-written
-- text read as the user's. It also read 'scheduler' (trusted) once the routine row was deleted.
-- So the author travels with the goal from here on:
--   routine.prompt_author -> trigger.goal_author (written with trigger.goal by the sync)
--                         -> task.goal_author    (copied by the fire, with the goal)
-- and policy.task_principal returns task.goal_author. NULL means "not known to be the user's":
-- existing triggers and tasks have no value, so a routine task without one is untrusted for the
-- Guard (a task of a definition trigger, with no routine, is unaffected). The sync fills a
-- trigger row within one sync interval, so a routine that fired before that reads untrusted once.
ALTER TABLE scheduling."trigger"
  ADD COLUMN IF NOT EXISTS goal_author text
    CHECK (goal_author IS NULL OR goal_author = 'user'
           OR goal_author ~ '^agent:[0-9A-HJKMNP-TV-Z]{26}$');
ALTER TABLE runtime.task
  ADD COLUMN IF NOT EXISTS goal_author text
    CHECK (goal_author IS NULL OR goal_author = 'user'
           OR goal_author ~ '^agent:[0-9A-HJKMNP-TV-Z]{26}$');

-- Recreated as in 0172 (same signature, SECURITY DEFINER owned by runtime_owner, EXECUTE only for
-- policy_owner) with goal_author as the last column. The return type changes, so it is dropped
-- first. The Guard selects its columns by name, so its query keeps working.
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
