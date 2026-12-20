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
