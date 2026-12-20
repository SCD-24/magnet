SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION runtime.plan_approval_by_setting() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_mode text := runtime.dev_setting_text(NEW.user_id, NEW.agent_id, NULL, 'plan_approval',
    ARRAY['always', 'risky', 'never']);
BEGIN
  IF v_mode = 'always' THEN
    NEW.approval_required := true;
  ELSIF v_mode = 'never'
      AND NOT (TG_OP = 'UPDATE' AND OLD.approval_required AND OLD.approved_at IS NULL) THEN
    NEW.approval_required := false;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_task_approval_by_setting() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_plan runtime.plan;
  v_max integer;
BEGIN
  SELECT p.* INTO v_plan FROM runtime.plan p WHERE p.id = NEW.plan_id AND p.user_id = NEW.user_id;
  IF v_plan.id IS NULL OR v_plan.approval_required THEN RETURN NULL; END IF;
  v_max := runtime.dev_setting_int(v_plan.user_id, v_plan.agent_id, NULL, 'plan_approval_tasks',
    0, 40);
  IF v_max > 0
     AND runtime.dev_setting_text(v_plan.user_id, v_plan.agent_id, NULL, 'plan_approval',
       ARRAY['always', 'risky', 'never']) <> 'never'
     AND (SELECT count(*) FROM runtime.plan_task t
          WHERE t.plan_id = v_plan.id AND t.user_id = v_plan.user_id) > v_max THEN
    UPDATE runtime.plan SET approval_required = true
    WHERE id = v_plan.id AND user_id = v_plan.user_id AND NOT approval_required;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_checks_apply(
  p_plan runtime.plan, p_ids text[], p_passed boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE v_attempts jsonb;
  v_limit integer := runtime.dev_setting_int(p_plan.user_id, p_plan.agent_id, NULL,
    'verify_attempts', 1, 10);
BEGIN
  IF p_passed THEN
    UPDATE runtime.plan_task t SET status = 'done', updated_at = now()
    WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = ANY (p_ids);
  ELSE
    INSERT INTO runtime.plan_attempt (plan_id, task_id, n, user_id, cause)
    SELECT p_plan.id, i, (SELECT coalesce(max(x.n), 0) + 1 FROM runtime.plan_attempt x
        WHERE x.plan_id = p_plan.id AND x.user_id = p_plan.user_id AND x.task_id = i),
      p_plan.user_id, 'verify_failed'
    FROM unnest(p_ids) i;
  END IF;
  SELECT coalesce(jsonb_object_agg(i, (SELECT count(*) FROM runtime.plan_attempt x
      WHERE x.plan_id = p_plan.id AND x.user_id = p_plan.user_id AND x.task_id = i
        AND x.cause = 'verify_failed')), '{}'::jsonb) INTO v_attempts
  FROM unnest(p_ids) i;
  RETURN jsonb_build_object('passed', p_passed,
    'done', CASE WHEN p_passed THEN to_jsonb(p_ids) ELSE '[]'::jsonb END, 'attempts', v_attempts,
    'escalate', NOT p_passed AND jsonb_path_exists(v_attempts, '$.* ? (@ >= $n)',
      jsonb_build_object('n', v_limit)),
    'attempt_limit', v_limit,
    'plan', runtime.plan_summary(p_plan.id));
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_task_start(
  p_plan runtime.plan, p_args jsonb, p_tainted boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE v_ids text[]; v_branch jsonb := p_args->'branch'; v_wave integer;
BEGIN
  IF p_plan.approval_required AND p_plan.approved_at IS NULL THEN
    RAISE EXCEPTION 'plan_needs_approval';
  END IF;
  IF v_branch IS NOT NULL AND NOT runtime.plan_text_ok(v_branch, 200) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  v_ids := runtime.plan_task_ids(p_plan, p_args->'ids', '{open,blocked}');
  IF EXISTS (SELECT 1 FROM runtime.plan_task t JOIN runtime.plan_task l
               ON l.plan_id = t.plan_id AND l.user_id = t.user_id
                 AND l.wave < t.wave AND l.status <> 'done'
             WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = ANY (v_ids)) THEN
    RAISE EXCEPTION 'plan_wave_not_ready';
  END IF;
  IF runtime.dev_setting_text(p_plan.user_id, p_plan.agent_id, NULL, 'review_mode',
       ARRAY['before_ship', 'per_wave', 'off']) = 'per_wave' THEN
    SELECT min(t.wave) INTO v_wave FROM runtime.plan_task t
    WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = ANY (v_ids);
    IF v_wave > 1 AND NOT EXISTS (SELECT 1 FROM runtime.plan_review r
        WHERE r.plan_id = p_plan.id AND r.user_id = p_plan.user_id AND r.status = 'recorded'
          AND r.verdict = 'pass' AND r.commit_sha = (SELECT c.commit_sha FROM runtime.plan_check c
            WHERE c.plan_id = p_plan.id AND c.user_id = p_plan.user_id AND c.scope = 'wave'
              AND c.wave = v_wave - 1 ORDER BY c.at DESC, c.id DESC LIMIT 1)) THEN
      RAISE EXCEPTION 'plan_wave_unreviewed' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  UPDATE runtime.plan_task t SET status = 'started', block_reason = NULL,
    branch = coalesce(v_branch #>> '{}', t.branch),
    tainted = t.tainted OR (v_branch IS NOT NULL AND coalesce(p_tainted, false)),
    updated_at = now()
  WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = ANY (v_ids);
END $$;

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['plan_approval_by_setting()', 'plan_task_approval_by_setting()',
    'plan_checks_apply(runtime.plan,text[],boolean)', 'plan_task_start(runtime.plan,jsonb,boolean)']
  LOOP
    EXECUTE format('ALTER FUNCTION runtime.%s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION runtime.%s FROM PUBLIC', f);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS plan_approval_by_setting ON runtime.plan;
CREATE TRIGGER plan_approval_by_setting
  BEFORE INSERT OR UPDATE OF risk, approval_required ON runtime.plan
  FOR EACH ROW EXECUTE FUNCTION runtime.plan_approval_by_setting();
DROP TRIGGER IF EXISTS plan_task_approval_by_setting ON runtime.plan_task;
CREATE TRIGGER plan_task_approval_by_setting
  AFTER INSERT ON runtime.plan_task
  FOR EACH ROW EXECUTE FUNCTION runtime.plan_task_approval_by_setting();
