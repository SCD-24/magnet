DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_plans') THEN
    CREATE ROLE platform_api_plans NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_plans', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_plans TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA runtime TO platform_api_plans;
GRANT SELECT ON runtime.plan, runtime.plan_task, runtime.plan_attempt, runtime.plan_link,
  runtime.plan_check, runtime.plan_review, runtime.plan_finding, runtime.plan_note,
  runtime.repo_map TO platform_api_plans;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_plans TO magnet_platform_api;
  END IF;
END
$$;

ALTER TABLE runtime.plan ADD COLUMN IF NOT EXISTS asked_at public.ulid;

CREATE OR REPLACE FUNCTION runtime.plan_version(p_plan_id public.ulid) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT md5(jsonb_build_array(p.goal, p.out_of_scope, p.assumptions, p.impact, p.risk::text,
      p.base_ref, p.base_sha)::text
    || coalesce((SELECT string_agg(jsonb_build_array(t.id, t.wave, t.title, t.brief, t.files::text,
          t.shared_files::text, t.done_when)::text, '' ORDER BY t.wave, t.position, t.id)
        FROM runtime.plan_task t WHERE t.plan_id = p.id AND t.user_id = p.user_id), ''))
  FROM runtime.plan p
  WHERE p.id = p_plan_id AND p.user_id = current_setting('app.user_id', true)
$$;

CREATE OR REPLACE FUNCTION runtime.plan_approve(p_plan_id public.ulid, p_version text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_plan runtime.plan;
  v_at timestamptz;
BEGIN
  IF coalesce(v_user, '') = '' THEN RAISE EXCEPTION 'plan_not_found'; END IF;
  SELECT p.* INTO v_plan FROM runtime.plan p
  WHERE p.id = p_plan_id AND p.user_id = v_user FOR UPDATE;
  IF v_plan.id IS NULL THEN RAISE EXCEPTION 'plan_not_found'; END IF;
  IF v_plan.status IN ('shipped', 'abandoned') THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  IF NOT v_plan.approval_required OR v_plan.approved_at IS NOT NULL THEN
    RAISE EXCEPTION 'plan_not_waiting';
  END IF;
  IF runtime.plan_version(p_plan_id) IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'plan_changed';
  END IF;
  UPDATE runtime.plan SET approved_at = now(), updated_at = now()
  WHERE id = v_plan.id AND user_id = v_user RETURNING approved_at INTO v_at;
  RETURN jsonb_build_object('approved_at', v_at);
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_clear_risk(
  p_plan_id public.ulid, p_flags text[], p_version text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  known constant text[] := '{deletes_data,changes_public_contract,changes_stored_format}';
  v_user text := current_setting('app.user_id', true);
  v_plan runtime.plan;
  v_risk jsonb;
  v_required boolean;
BEGIN
  IF coalesce(v_user, '') = '' THEN RAISE EXCEPTION 'plan_not_found'; END IF;
  SELECT p.* INTO v_plan FROM runtime.plan p
  WHERE p.id = p_plan_id AND p.user_id = v_user FOR UPDATE;
  IF v_plan.id IS NULL THEN RAISE EXCEPTION 'plan_not_found'; END IF;
  IF v_plan.status IN ('shipped', 'abandoned') THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  IF NOT coalesce(cardinality(p_flags) BETWEEN 1 AND 3 AND p_flags <@ known
       AND (SELECT count(DISTINCT f) = count(*) FROM unnest(p_flags) f), false) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_flags) f
             WHERE v_plan.risk->f IS DISTINCT FROM 'true'::jsonb) THEN
    RAISE EXCEPTION 'plan_not_waiting';
  END IF;
  IF runtime.plan_version(p_plan_id) IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'plan_changed';
  END IF;
  v_risk := v_plan.risk || (SELECT jsonb_object_agg(f, false) FROM unnest(p_flags) f);
  v_required := jsonb_path_exists(v_risk, '$.* ? (@ == true)');
  UPDATE runtime.plan SET risk = v_risk, approval_required = v_required,
    approved_at = CASE WHEN v_required THEN approved_at END, updated_at = now()
  WHERE id = v_plan.id AND user_id = v_user;
  RETURN jsonb_build_object('risk', v_risk, 'approval_required', v_required);
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_ack_finding(p_plan_id public.ulid, p_finding_id public.ulid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_plan runtime.plan;
  v_finding runtime.plan_finding;
BEGIN
  IF coalesce(v_user, '') = '' THEN RAISE EXCEPTION 'plan_not_found'; END IF;
  SELECT p.* INTO v_plan FROM runtime.plan p
  WHERE p.id = p_plan_id AND p.user_id = v_user FOR UPDATE;
  IF v_plan.id IS NULL THEN RAISE EXCEPTION 'plan_not_found'; END IF;
  SELECT f.* INTO v_finding FROM runtime.plan_finding f
  WHERE f.id = p_finding_id AND f.plan_id = p_plan_id AND f.user_id = v_user FOR UPDATE;
  IF v_finding.id IS NULL THEN RAISE EXCEPTION 'plan_finding_unknown'; END IF;
  IF NOT v_finding.ack_required THEN RAISE EXCEPTION 'plan_not_waiting'; END IF;
  IF v_finding.acked_at IS NULL THEN
    UPDATE runtime.plan_finding SET acked_at = now()
    WHERE id = v_finding.id AND plan_id = p_plan_id AND user_id = v_user
    RETURNING acked_at INTO v_finding.acked_at;
  END IF;
  RETURN jsonb_build_object('acked_at', v_finding.acked_at);
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_state_from(p_to text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE p_to
    WHEN 'pause' THEN '{open}'
    WHEN 'resume' THEN '{paused}'
    WHEN 'needs_user' THEN '{open,paused}'
    WHEN 'abandon' THEN '{open,paused,needs_user,ready_to_ship,abandoned}'
    WHEN 'reopen' THEN '{shipped,abandoned,ready_to_ship}' END::text[]
$$;

CREATE OR REPLACE FUNCTION runtime.plan_user_turn(
  p_task_id public.ulid, p_user public.ulid, p_asked public.ulid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT EXISTS (SELECT 1 FROM runtime.task t
    WHERE t.id = p_task_id AND t.user_id = p_user AND t.requested_by = 'user'
      AND t.routine_id IS NULL AND t.parent_task_id IS NULL AND NOT t.unattended
      AND (p_asked IS NULL OR p_task_id::text COLLATE "C" > p_asked::text COLLATE "C"))
$$;

CREATE OR REPLACE FUNCTION runtime.plan_state_check(
  p_plan runtime.plan, a runtime.plan_caller, p_args jsonb)
RETURNS void LANGUAGE plpgsql STABLE SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  v_to text := p_args->>'to';
  v_turn boolean := runtime.plan_user_turn(a.task_id, a.user_id, p_plan.asked_at);
BEGIN
  IF runtime.plan_state_from(v_to) IS NULL
     OR (p_args->'reason' IS NOT NULL AND NOT runtime.plan_text_ok(p_args->'reason', 4000))
     OR (v_to = 'needs_user' AND NOT runtime.plan_text_ok(p_args->'question', 4000)) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF v_to = 'resume' AND p_plan.status = 'needs_user' AND NOT v_turn THEN
    RAISE EXCEPTION 'plan_waits_for_user';
  END IF;
  IF NOT (p_plan.status = ANY (runtime.plan_state_from(v_to))
          OR (v_to = 'resume' AND p_plan.status = 'needs_user')) THEN
    RAISE EXCEPTION 'plan_not_open';
  END IF;
  IF v_to = 'reopen' AND p_plan.asked_at IS NOT NULL AND NOT v_turn THEN
    RAISE EXCEPTION 'plan_waits_for_user';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_state(p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_to text := p_args->>'to';
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  IF v_to = 'reopen' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('plans:' || a.user_id || ':' || a.agent_id, 0));
  END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, true);
  PERFORM runtime.plan_state_check(v_plan, a, p_args);
  IF v_to = 'reopen' AND v_plan.status IN ('shipped', 'abandoned') THEN
    PERFORM runtime.plan_limit(a, NULL);
  END IF;
  BEGIN
    UPDATE runtime.plan SET status = CASE v_to WHEN 'pause' THEN 'paused'
        WHEN 'abandon' THEN 'abandoned' WHEN 'needs_user' THEN 'needs_user' ELSE 'open' END,
      status_reason = p_args->>'reason',
      question = CASE WHEN v_to = 'needs_user' THEN p_args->>'question' END,
      asked_at = CASE WHEN v_to = 'needs_user' THEN runtime.plan_new_id()
        WHEN v_to = 'abandon' AND v_plan.status IN ('needs_user', 'abandoned') THEN asked_at END,
      tainted = tainted OR a.tainted, updated_at = now()
    WHERE id = v_plan.id AND user_id = a.user_id;
  EXCEPTION WHEN unique_violation THEN
    -- A reopen met the one-open-plan index: the repo key has another plan that is not closed.
    RAISE EXCEPTION 'plan_open_exists';
  END;
  RETURN jsonb_build_object('plan', runtime.plan_summary(v_plan.id));
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_update_fields(
  p_plan runtime.plan, p_args jsonb, p_tainted boolean)
RETURNS void LANGUAGE sql SET search_path = pg_catalog, runtime, public AS $$
  UPDATE runtime.plan SET goal = coalesce(p_args->>'goal', goal),
    out_of_scope = coalesce(p_args->>'out_of_scope', out_of_scope),
    assumptions = coalesce(p_args->>'assumptions', assumptions),
    impact = coalesce(p_args->>'impact', impact), branch = coalesce(p_args->>'branch', branch),
    approved_at = CASE WHEN approval_required AND (coalesce(p_args->>'goal', goal),
        coalesce(p_args->>'out_of_scope', out_of_scope),
        coalesce(p_args->>'assumptions', assumptions), coalesce(p_args->>'impact', impact))
      IS DISTINCT FROM (p_plan.goal, p_plan.out_of_scope, p_plan.assumptions, p_plan.impact)
      THEN NULL ELSE approved_at END,
    tainted = tainted OR coalesce(p_tainted, false), updated_at = now()
  WHERE id = p_plan.id AND user_id = p_plan.user_id
$$;
CREATE OR REPLACE FUNCTION runtime.plan_update_base(p_plan runtime.plan, p_args jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
BEGIN
  IF NOT p_args ?| ARRAY['base_ref', 'base_sha'] THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM runtime.plan_task t WHERE t.plan_id = p_plan.id
               AND t.user_id = p_plan.user_id AND t.status <> 'open')
     OR EXISTS (SELECT 1 FROM runtime.plan_attempt a
                WHERE a.plan_id = p_plan.id AND a.user_id = p_plan.user_id) THEN
    RAISE EXCEPTION 'plan_base_locked';
  END IF;
  UPDATE runtime.plan SET base_ref = coalesce(p_args->>'base_ref', base_ref),
    base_sha = coalesce(p_args->>'base_sha', base_sha),
    approved_at = CASE WHEN approval_required
      AND (coalesce(p_args->>'base_ref', base_ref), coalesce(p_args->>'base_sha', base_sha))
        IS DISTINCT FROM (p_plan.base_ref, p_plan.base_sha) THEN NULL ELSE approved_at END
  WHERE id = p_plan.id AND user_id = p_plan.user_id;
END $$;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('plan_version', 'plan_approve', 'plan_clear_risk', 'plan_ack_finding',
        'plan_state_from', 'plan_user_turn', 'plan_state_check', 'plan_state',
        'plan_update_fields', 'plan_update_base')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.plan_state(public.ulid, jsonb, boolean) TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_version(public.ulid) TO platform_api_plans;
GRANT EXECUTE ON FUNCTION runtime.plan_approve(public.ulid, text) TO platform_api_plans;
GRANT EXECUTE ON FUNCTION runtime.plan_clear_risk(public.ulid, text[], text) TO platform_api_plans;
GRANT EXECUTE ON FUNCTION runtime.plan_ack_finding(public.ulid, public.ulid) TO platform_api_plans;
