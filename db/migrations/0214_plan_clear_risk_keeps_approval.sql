-- Owning component: operational-store (clearing a risk flag keeps an approval the plan still needs,
-- and answers what the plan row holds; additive, idempotent).
-- runtime.plan_clear_risk (0184) replaced. Same signature, answer keys, refusals and lock order (the
-- runtime.plan row FOR UPDATE, nothing else). Two changes:
-- 1. The plan still needs approval after the clear when a true risk flag is left, or when the plan
--    holds more than plan_approval_tasks tasks (n above 0) and plan_approval is not 'never': the
--    rule of runtime.plan_task_approval_by_setting (0210). The trigger
--    runtime.plan_approval_by_setting (0210) then applies plan_approval to the row as on every
--    update of approval_required.
-- 2. The answer's approval_required is the one the row stores after that trigger. An approval
--    (approved_at) is kept while the row still needs approval and cleared when it needs none.
--    Under plan_approval 'always' a cleared plan so keeps its approval and is not approved again.
-- Every setting is read from runtime.dev_setting (0207) only through its helpers; reading it takes
-- no row lock. The function is SECURITY DEFINER, owned by runtime_owner, closed to PUBLIC and
-- granted to platform_api_plans only, and is SET search_path = pg_catalog, runtime, public, pg_temp:
-- pg_temp last, so no temporary object a caller creates can shadow a name. This migration replaces
-- one function and locks no table. Previous-release pods meet the same answer keys, and under the
-- default settings the same answers.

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
