-- Owning component: operational-store (what the worker and the Guard may read of the development
-- settings; additive, idempotent).
-- Every setting is read from runtime.dev_setting (0207) only through its typed helpers: the
-- agent's row, else the user's row, else the default; a row whose value does not fit its key reads
-- as the default, so a malformed row never answers with a looser value than the default.
-- 1. runtime.plan_context(task, args) -> {settings, tainted}: the settings the worker plans by
--    (review_mode, plan_approval, verify_attempts, wave_width, force_with_lease, job_minutes_max,
--    rerun_failed, test_first, question_style, map_in_repo, check_budget, affected_tests), each
--    resolved for the user and the agent of the calling task (a sub-agent's task reads its parent
--    agent's settings). It never refuses for a plan: no setting depends on one, so the plan named
--    in args is not looked up (plan_load records a link, and this function writes nothing and
--    locks nothing). An unknown task is refused with plan_task_unknown, as every plan function.
--    EXECUTE for agent_worker_plan only.
-- 2. policy.dev_registry_hosts(): the user's registry_hosts (user-only key), the string elements
--    that are lower-case host names, at most 20; a malformed value yields no host.
-- 3. policy.dev_job_minutes_max(agent): the cap on a job's minutes, 1..120, 120 when nothing valid
--    is stored. NULL with no user; the Guard treats that as an error, never as "no cap".
-- 4. policy.dev_agent_attended(agent): true only when one of the agent's own open tasks has a run
--    AND no open task of the agent, its sub-agents' tasks included, is unattended. False for no
--    user, a text that is not a ULID, and no such task.
-- The user is never an argument: every function takes it from app.user_id and filters every table
-- by it. Every function is SET search_path = pg_catalog, runtime, public, pg_temp: pg_temp last, so
-- no temporary object a caller creates can shadow a name inside a SECURITY DEFINER body, and every
-- table, type and function is named schema-qualified anyway. This migration adds functions only
-- and locks no table.

CREATE OR REPLACE FUNCTION runtime.plan_context(p_task_id public.ulid, p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, false);
  u text := a.user_id;
  g public.ulid := a.agent_id;
BEGIN
  RETURN jsonb_build_object('settings', jsonb_build_object(
    'review_mode', runtime.dev_setting_text(u, g, NULL, 'review_mode',
      ARRAY['before_ship', 'per_wave', 'off']),
    'plan_approval', runtime.dev_setting_text(u, g, NULL, 'plan_approval',
      ARRAY['always', 'risky', 'never']),
    'verify_attempts', runtime.dev_setting_int(u, g, NULL, 'verify_attempts', 1, 10),
    'wave_width', runtime.dev_setting_json(u, g, NULL, 'wave_width'),
    'force_with_lease', runtime.dev_setting_bool(u, g, NULL, 'force_with_lease'),
    'job_minutes_max', runtime.dev_setting_int(u, g, NULL, 'job_minutes_max', 1, 120),
    'rerun_failed', runtime.dev_setting_bool(u, g, NULL, 'rerun_failed'),
    'test_first', runtime.dev_setting_bool(u, g, NULL, 'test_first'),
    'question_style', runtime.dev_setting_text(u, g, NULL, 'question_style',
      ARRAY['ask', 'assume_and_note']),
    'map_in_repo', runtime.dev_setting_bool(u, g, NULL, 'map_in_repo'),
    'check_budget', runtime.dev_setting_text(u, g, NULL, 'check_budget',
      ARRAY['off', 'warn', 'fail']),
    'affected_tests', runtime.dev_setting_bool(u, g, NULL, 'affected_tests')),
    'tainted', false);
END $$;
ALTER FUNCTION runtime.plan_context(public.ulid, jsonb) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_context(public.ulid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.plan_context(public.ulid, jsonb) TO agent_worker_plan;

DROP FUNCTION IF EXISTS policy.dev_registry_hosts();
CREATE FUNCTION policy.dev_registry_hosts()
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  SELECT e.x #>> '{}'
  FROM (SELECT current_setting('app.user_id', true) AS u) me
  CROSS JOIN LATERAL (SELECT runtime.dev_setting_json(me.u, NULL, NULL, 'registry_hosts') AS v) j
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(j.v) = 'array' THEN j.v ELSE '[]'::jsonb END)
    WITH ORDINALITY e(x, n)
  WHERE coalesce(me.u, '') <> ''
    AND jsonb_typeof(e.x) = 'string'
    AND char_length(e.x #>> '{}') <= 253
    AND e.x #>> '{}' <> 'localhost'
    AND e.x #>> '{}' ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{1,63}$'
    AND e.n <= 20
  ORDER BY e.n
$$;

DROP FUNCTION IF EXISTS policy.dev_job_minutes_max(text);
CREATE FUNCTION policy.dev_job_minutes_max(p_agent_id text)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  SELECT runtime.dev_setting_int(me.u,
    CASE WHEN p_agent_id ~ '^[0-9A-HJKMNP-TV-Z]{26}$' THEN p_agent_id::public.ulid END,
    NULL, 'job_minutes_max', 1, 120)
  FROM (SELECT current_setting('app.user_id', true) AS u) me
  WHERE coalesce(me.u, '') <> ''
$$;

DROP FUNCTION IF EXISTS policy.dev_agent_attended(text);
CREATE FUNCTION policy.dev_agent_attended(p_agent_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  WITH me AS (
    SELECT current_setting('app.user_id', true) AS u
    WHERE coalesce(current_setting('app.user_id', true), '') <> ''
      AND p_agent_id ~ '^[0-9A-HJKMNP-TV-Z]{26}$'
  ),
  child AS (
    SELECT s.child_task_id AS id FROM runtime.sub_agent s, me
    WHERE s.user_id = me.u AND s.agent_id = p_agent_id::public.ulid
  ),
  open AS (
    SELECT t.run_id IS NOT NULL AND t.owner_agent_id = p_agent_id
        AND NOT EXISTS (SELECT 1 FROM child c WHERE c.id = t.id) AS own_run,
      t.unattended
    FROM runtime.task t, me
    WHERE t.user_id = me.u AND t.status NOT IN ('done', 'failed', 'cancelled')
      AND (t.owner_agent_id = p_agent_id OR EXISTS (SELECT 1 FROM child c WHERE c.id = t.id))
  )
  SELECT coalesce(bool_or(own_run), false) AND NOT coalesce(bool_or(unattended), false)
  FROM open
$$;

GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.dev_registry_hosts() OWNER TO runtime_owner;
ALTER FUNCTION policy.dev_job_minutes_max(text) OWNER TO runtime_owner;
ALTER FUNCTION policy.dev_agent_attended(text) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.dev_registry_hosts() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION policy.dev_job_minutes_max(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION policy.dev_agent_attended(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.dev_registry_hosts() TO policy_owner;
GRANT EXECUTE ON FUNCTION policy.dev_job_minutes_max(text) TO policy_owner;
GRANT EXECUTE ON FUNCTION policy.dev_agent_attended(text) TO policy_owner;
