CREATE OR REPLACE FUNCTION runtime.plan_update(p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_key text;
  v_standards jsonb;
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  IF NOT coalesce(p_args->>'plan' ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$', false)
     OR NOT runtime.plan_fields_ok(p_args, CASE WHEN p_args ? 'remote'
       THEN ARRAY['repo_key', 'repo_label'] ELSE '{}'::text[] END) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF p_args ? 'remote' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'plan:' || a.user_id || ':' || a.agent_id || ':' || (p_args->>'repo_key'), 0));
  END IF;
  v_plan := runtime.plan_load((p_args->>'plan')::public.ulid, a, true);
  IF v_plan.status NOT IN ('open', 'ready_to_ship') THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  PERFORM runtime.plan_update_fields(v_plan, p_args, a.tainted);
  PERFORM runtime.plan_update_base(v_plan, p_args);
  PERFORM runtime.plan_update_remote(v_plan, p_args);
  PERFORM runtime.plan_update_risk(v_plan, p_args->'risk');
  PERFORM runtime.plan_update_tasks(v_plan, p_args, a.tainted);
  IF p_args ? 'repo_standards' THEN
    -- The repo key as it is now: `remote` above may have re-keyed a local plan.
    SELECT p.repo_key INTO v_key FROM runtime.plan p
    WHERE p.id = v_plan.id AND p.user_id = v_plan.user_id;
    v_standards := runtime.repo_standard_put(a.user_id, v_plan.agent_id, v_key,
      p_args->'repo_standards');
    RETURN jsonb_build_object('plan', runtime.plan_summary(v_plan.id), 'standards', v_standards);
  END IF;
  RETURN jsonb_build_object('plan', runtime.plan_summary(v_plan.id));
END $$;
ALTER FUNCTION runtime.plan_update(public.ulid, jsonb, boolean) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_update(public.ulid, jsonb, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.plan_update(public.ulid, jsonb, boolean) TO agent_worker_plan;

CREATE OR REPLACE FUNCTION runtime.plan_context_repo_key(a runtime.plan_caller, p_args jsonb)
RETURNS text LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_plan text;
  v_key text;
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN
    v_plan := a.sub_plan_id;
  ELSIF jsonb_typeof(p_args) = 'object'
    AND coalesce(p_args->>'plan' ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$', false) THEN
    v_plan := p_args->>'plan';
  END IF;
  IF v_plan IS NULL THEN RETURN NULL; END IF;
  SELECT p.repo_key INTO v_key FROM runtime.plan p
  WHERE p.id = v_plan::public.ulid AND p.user_id = a.user_id AND p.agent_id = a.agent_id;
  RETURN v_key;
END $$;
ALTER FUNCTION runtime.plan_context_repo_key(runtime.plan_caller, jsonb) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_context_repo_key(runtime.plan_caller, jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION runtime.plan_context(p_task_id public.ulid, p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, false);
  u text := a.user_id;
  g public.ulid := a.agent_id;
  v_std jsonb := runtime.dev_standards_merged(u, g, runtime.plan_context_repo_key(a, p_args));
  v_any boolean;
  v_repo boolean;
  v_out jsonb;
BEGIN
  v_any := coalesce(v_std->'groups', '{}') <> '{}'::jsonb
    OR coalesce(v_std->'notes', '{}') <> '{}'::jsonb;
  v_repo := v_any AND (EXISTS (
      SELECT 1 FROM jsonb_each(v_std->'groups') x(grp, body), jsonb_each(x.body) k(key, v)
      WHERE k.v->>'source' = 'repo')
    OR EXISTS (
      SELECT 1 FROM jsonb_each(v_std->'notes') x(grp, list), jsonb_array_elements(x.list) n(e)
      WHERE n.e->>'source' = 'repo'));
  v_out := jsonb_build_object('settings', jsonb_build_object(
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
    'tainted', v_repo);
  IF NOT v_any THEN RETURN v_out; END IF;
  -- The pending repo values stay with the user: the agent sees only how many there are.
  IF jsonb_typeof(v_std->'repo') = 'object' THEN
    v_std := jsonb_set(v_std, '{repo,loosens}',
      to_jsonb(coalesce(jsonb_array_length(v_std #> '{repo,loosens}'), 0)));
  END IF;
  RETURN v_out || jsonb_build_object('standards', v_std);
END $$;
ALTER FUNCTION runtime.plan_context(public.ulid, jsonb) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_context(public.ulid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.plan_context(public.ulid, jsonb) TO agent_worker_plan;

CREATE OR REPLACE FUNCTION runtime.repo_standard_decide(p_plan_id public.ulid, p_sha256 text,
  p_approve boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_key text;
  v_agent public.ulid;
  r runtime.repo_standard;
  v_list jsonb;
  v_rows integer;
  v_repo jsonb;
BEGIN
  IF coalesce(v_user, '') <> '' THEN
    SELECT p.repo_key, p.agent_id INTO v_key, v_agent FROM runtime.plan p
    WHERE p.id = p_plan_id AND p.user_id = v_user;
  END IF;
  IF v_key IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'plan_not_found';
  END IF;
  SELECT * INTO r FROM runtime.repo_standard s
  WHERE s.user_id = v_user AND s.repo_key = v_key FOR UPDATE;
  IF r.user_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'standards_none';
  END IF;
  IF r.doc_sha256 IS DISTINCT FROM p_sha256 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'standards_changed';
  END IF;
  IF p_approve THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('group', x.e->'group', 'key', x.e->'key',
        'repo_value', x.e->'repo_value') ORDER BY x.n), '[]')
      INTO v_list
    FROM jsonb_array_elements(runtime.dev_standards_effect(
      runtime.dev_standards_values(runtime.dev_standards_base(v_user, v_agent)), r.doc)
      -> 'pending') WITH ORDINALITY x(e, n);
    UPDATE runtime.repo_standard s
    SET approved_sha256 = p_sha256, approved_loosens = v_list, rejected = s.rejected - p_sha256
    WHERE s.user_id = v_user AND s.repo_key = v_key AND s.doc_sha256 = p_sha256;
  ELSE
    -- The hash is appended once, after the other rejected hashes; the oldest beyond 20 drop.
    UPDATE runtime.repo_standard s
    SET rejected = (SELECT coalesce(jsonb_agg(x.e ORDER BY x.n), '[]')
        FROM jsonb_array_elements((s.rejected - p_sha256) || to_jsonb(p_sha256))
          WITH ORDINALITY x(e, n)
        WHERE x.n > jsonb_array_length(s.rejected - p_sha256) + 1 - 20),
      approved_loosens = CASE WHEN s.approved_sha256 = p_sha256 THEN '[]'::jsonb
        ELSE s.approved_loosens END,
      approved_sha256 = CASE WHEN s.approved_sha256 = p_sha256 THEN NULL
        ELSE s.approved_sha256 END
    WHERE s.user_id = v_user AND s.repo_key = v_key AND s.doc_sha256 = p_sha256;
  END IF;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'standards_changed';
  END IF;
  v_repo := runtime.dev_standards_merged(v_user, v_agent, v_key) -> 'repo';
  RETURN jsonb_build_object('sha256', v_repo -> 'sha256', 'state', v_repo -> 'state',
    'loosens', jsonb_array_length(v_repo -> 'loosens'));
END $$;
ALTER FUNCTION runtime.repo_standard_decide(public.ulid, text, boolean) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.repo_standard_decide(public.ulid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.repo_standard_decide(public.ulid, text, boolean)
  TO platform_api_plans;

CREATE OR REPLACE FUNCTION runtime.plan_standards_view(p_plan_id public.ulid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_key text;
  v_agent public.ulid;
BEGIN
  IF coalesce(v_user, '') = '' THEN RETURN NULL; END IF;
  SELECT p.repo_key, p.agent_id INTO v_key, v_agent FROM runtime.plan p
  WHERE p.id = p_plan_id AND p.user_id = v_user;
  IF v_key IS NULL THEN RETURN NULL; END IF;
  RETURN runtime.dev_standards_merged(v_user, v_agent, v_key);
END $$;
ALTER FUNCTION runtime.plan_standards_view(public.ulid) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_standards_view(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.plan_standards_view(public.ulid) TO platform_api_plans;
