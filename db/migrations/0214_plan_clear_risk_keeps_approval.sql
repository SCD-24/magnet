CREATE OR REPLACE FUNCTION runtime.plan_clear_risk(
  p_plan_id public.ulid, p_flags text[], p_version text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  known constant text[] := '{deletes_data,changes_public_contract,changes_stored_format}';
  v_user text := current_setting('app.user_id', true);
  v_plan runtime.plan;
  v_risk jsonb;
  v_required boolean;
  v_max integer;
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
  IF NOT v_required THEN
    v_max := runtime.dev_setting_int(v_plan.user_id, v_plan.agent_id, NULL, 'plan_approval_tasks',
      0, 40);
    v_required := v_max > 0
      AND runtime.dev_setting_text(v_plan.user_id, v_plan.agent_id, NULL, 'plan_approval',
        ARRAY['always', 'risky', 'never']) <> 'never'
      AND (SELECT count(*) FROM runtime.plan_task t
           WHERE t.plan_id = v_plan.id AND t.user_id = v_plan.user_id) > v_max;
  END IF;
  UPDATE runtime.plan SET risk = v_risk, approval_required = v_required, updated_at = now()
  WHERE id = v_plan.id AND user_id = v_user
  RETURNING approval_required INTO v_required;
  IF NOT v_required THEN
    UPDATE runtime.plan SET approved_at = NULL
    WHERE id = v_plan.id AND user_id = v_user AND approved_at IS NOT NULL;
  END IF;
  RETURN jsonb_build_object('risk', v_risk, 'approval_required', v_required);
END $$;

ALTER FUNCTION runtime.plan_clear_risk(public.ulid, text[], text) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_clear_risk(public.ulid, text[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.plan_clear_risk(public.ulid, text[], text) TO platform_api_plans;
