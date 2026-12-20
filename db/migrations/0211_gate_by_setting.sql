CREATE OR REPLACE FUNCTION runtime.plan_gate_store_clauses(p_plan runtime.plan, p_head text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_tasks integer; v_open integer; v_findings integer; v_none boolean; v_run boolean; v_review boolean;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE t.status <> 'done') INTO v_tasks, v_open
  FROM runtime.plan_task t WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id;
  v_none := runtime.dev_setting_bool(p_plan.user_id, NULL, p_plan.repo_key, 'no_checks');
  v_run := EXISTS (SELECT 1 FROM runtime.verify_run r WHERE r.plan_id = p_plan.id
    AND r.user_id = p_plan.user_id AND r.kind = 'verify' AND r.scope = 'plan'
    AND r.state = 'passed' AND r.commit_sha = p_head
    AND EXISTS (SELECT 1 FROM runtime.verify_result x WHERE x.run_id = r.id
      AND x.user_id = r.user_id AND x.tier <> 'setup'));
  v_review := coalesce((SELECT v.verdict = 'pass' FROM runtime.plan_review v
    WHERE v.plan_id = p_plan.id AND v.user_id = p_plan.user_id AND v.status = 'recorded'
      AND v.commit_sha = p_head
    ORDER BY v.recorded_at DESC NULLS LAST, v.id DESC LIMIT 1), false);
  SELECT count(*) INTO v_findings FROM runtime.plan_finding f
  WHERE f.plan_id = p_plan.id AND f.user_id = p_plan.user_id
    AND ((f.severity = 'blocking' AND f.status = 'open') OR (f.ack_required AND f.acked_at IS NULL));
  RETURN jsonb_build_array(
    runtime.plan_gate_clause('tasks', v_tasks > 0 AND v_open = 0, CASE WHEN v_tasks = 0
      THEN 'the plan has no task' ELSE format('%s of %s tasks done', v_tasks - v_open, v_tasks) END),
    runtime.plan_gate_clause('checks', v_run OR v_none, CASE WHEN v_run THEN 'the checks passed on this commit'
      WHEN v_none THEN 'the user set this repository to have no checks'
      ELSE 'no passed verify of the plan on this commit' END),
    runtime.plan_gate_clause('review', v_review, CASE WHEN v_review THEN 'a review passed this commit'
      ELSE 'no passed review of this commit' END),
    runtime.plan_gate_clause('findings', v_findings = 0, CASE WHEN v_findings = 0
      THEN 'no finding open or waiting for acknowledgement'
      ELSE format('%s findings open or waiting for acknowledgement', v_findings) END));
END $$;
ALTER FUNCTION runtime.plan_gate_store_clauses(runtime.plan, text) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_gate_store_clauses(runtime.plan, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION runtime.plan_gate_finish(p_run_id public.ulid, p_facts jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_run runtime.verify_run := runtime.plan_run_lock(p_run_id, false);
  v_plan runtime.plan;
  v_old runtime.plan_gate;
  v_gate runtime.plan_gate;
  v_remote text;
  v_acked boolean;
  v_clauses jsonb;
  v_required boolean;
  v_mode text;
  v_list jsonb;
  v_off text[];
BEGIN
  IF v_run.kind <> 'gate' OR v_run.state <> 'running' OR v_run.commit_sha IS NULL THEN
    RAISE EXCEPTION 'plan_run_state';
  END IF;
  SELECT p.* INTO v_plan FROM runtime.plan p WHERE p.id = v_run.plan_id AND p.user_id = v_run.user_id;
  IF v_plan.status <> 'open' THEN
    UPDATE runtime.verify_run r SET state = 'failed', error = 'plan_not_open', finished_at = now()
    WHERE r.id = v_run.id AND r.user_id = v_run.user_id;
    RETURN jsonb_build_object('refused', 'plan_not_open');
  END IF;
  IF NOT runtime.plan_gate_facts_ok(p_facts) THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  v_remote := nullif(p_facts->>'remote_base_sha', '');
  SELECT g.* INTO v_old FROM runtime.plan_gate g
  WHERE g.plan_id = v_plan.id AND g.user_id = v_run.user_id FOR UPDATE;
  v_acked := coalesce(v_old.acked_commit = v_run.commit_sha AND v_old.commit_sha = v_run.commit_sha
    AND v_old.remote_base_sha IS NOT DISTINCT FROM v_remote, false);
  v_list := runtime.dev_setting_json(v_plan.user_id, v_plan.agent_id, NULL, 'gate_clauses_off');
  v_off := ARRAY(SELECT DISTINCT e #>> '{}'
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_list) = 'array' THEN v_list
      ELSE '[]'::jsonb END) e
    WHERE jsonb_typeof(e) = 'string'
      AND e #>> '{}' IN ('checks', 'findings', 'base', 'check_files'));
  IF runtime.dev_setting_text(v_plan.user_id, v_plan.agent_id, NULL, 'review_mode',
      ARRAY['before_ship', 'per_wave', 'off']) = 'off' THEN
    v_off := v_off || 'review'::text;
  END IF;
  IF coalesce(jsonb_path_exists(v_plan.risk, '$.* ? (@ == true)'), false)
      AND runtime.dev_setting_text(v_plan.user_id, v_plan.agent_id, NULL, 'plan_approval',
        ARRAY['always', 'risky', 'never']) = 'never' THEN
    v_off := v_off || 'approval'::text;
  END IF;
  v_clauses := runtime.plan_gate_store_clauses(v_plan, v_run.commit_sha)
    || runtime.plan_gate_fact_clauses(v_plan, p_facts, v_acked);
  SELECT jsonb_agg(CASE WHEN x.c->>'id' = ANY (v_off) THEN jsonb_build_object('id', x.c->>'id',
      'ok', true, 'off', true, 'detail', 'off by setting') ELSE x.c END ORDER BY x.o)
  INTO v_clauses FROM jsonb_array_elements(v_clauses) WITH ORDINALITY x(c, o);
  v_gate := runtime.plan_gate_put(v_plan, v_run.commit_sha, v_remote,
    runtime.plan_gate_state(v_clauses), v_clauses, runtime.plan_gate_cut(p_facts->'check_files'),
    v_acked);
  v_required := runtime.agent_requires_gate(v_plan.user_id, v_plan.agent_id);
  IF v_gate.state = 'passed' OR (NOT v_required AND runtime.plan_gate_old_ok(v_plan)) THEN
    v_mode := runtime.plan_gate_ship(v_plan, v_run);
  END IF;
  UPDATE runtime.verify_run r SET state = CASE WHEN v_mode IS NULL THEN 'failed' ELSE 'passed' END,
    finished_at = now()
  WHERE r.id = v_run.id AND r.user_id = v_run.user_id;
  RETURN jsonb_build_object('gate', jsonb_build_object('state', v_gate.state,
      'commit', v_gate.commit_sha, 'clauses', v_gate.clauses, 'check_files', v_gate.check_files,
      'reduced', cardinality(v_off) > 0),
    'required', v_required, 'ready', v_mode IS NOT NULL, 'mode', v_mode,
    'force_with_lease', runtime.dev_setting_bool(v_plan.user_id, v_plan.agent_id, NULL,
      'force_with_lease'),
    'plan', runtime.plan_summary(v_plan.id));
END $$;
ALTER FUNCTION runtime.plan_gate_finish(public.ulid, jsonb) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_gate_finish(public.ulid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.plan_gate_finish(public.ulid, jsonb) TO runtime_service;

DROP FUNCTION IF EXISTS policy.dev_branch_gate(text, text, text, boolean);
CREATE FUNCTION policy.dev_branch_gate(
  p_agent_id text, p_repo_key text, p_branch text, p_fold_case boolean)
RETURNS TABLE (
  plan_id text,
  plan_agent_id text,
  plan_status text,
  base_ref text,
  required boolean,
  gate_state text,
  gate_commit text,
  gate_acked boolean,
  gate_remote_base text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  WITH me AS (
    SELECT current_setting('app.user_id', true) AS u
    WHERE coalesce(current_setting('app.user_id', true), '') <> ''
  ),
  plans AS (
    SELECT p.id, p.agent_id, p.status, p.base_ref, p.updated_at
    FROM runtime.plan p, me
    WHERE p.user_id = me.u
      AND p.status <> 'abandoned'
      AND p.branch = p_branch
      AND CASE WHEN p_fold_case IS TRUE THEN lower(p.repo_key) = lower(p_repo_key)
               ELSE p.repo_key = p_repo_key END
  ),
  newest AS (
    SELECT * FROM plans ORDER BY updated_at DESC, id DESC LIMIT 1
  ),
  req AS (
    SELECT coalesce(runtime.agent_requires_gate(me.u,
        CASE WHEN p_agent_id ~ '^[0-9A-HJKMNP-TV-Z]{26}$' THEN p_agent_id::public.ulid END), false)
      OR EXISTS (SELECT 1 FROM plans
                 WHERE coalesce(runtime.agent_requires_gate(me.u, plans.agent_id), false))
      AS required
    FROM me
  )
  SELECT n.id::text, n.agent_id::text, n.status, n.base_ref, req.required,
    CASE WHEN g.state = 'passed' AND n.status NOT IN ('ready_to_ship', 'shipped') THEN 'stale'
         ELSE g.state END,
    g.commit_sha,
    (g.acked_commit IS NOT NULL AND g.acked_commit = g.commit_sha)
      OR coalesce(jsonb_path_exists(g.clauses, '$[*] ? (@.off == true)'), false),
    g.remote_base_sha
  FROM me
  CROSS JOIN req
  LEFT JOIN newest n ON true
  LEFT JOIN runtime.plan_gate g ON g.plan_id = n.id AND g.user_id = me.u
$$;

GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.dev_branch_gate(text, text, text, boolean) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.dev_branch_gate(text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.dev_branch_gate(text, text, text, boolean) TO policy_owner;
