CREATE OR REPLACE FUNCTION runtime.agent_requires_gate(p_user text, p_agent public.ulid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT coalesce((SELECT s.require_gate FROM runtime.dev_agent_setting s
    WHERE s.user_id = p_user AND s.agent_id = p_agent), false)
$$;

CREATE OR REPLACE FUNCTION runtime.plan_gate_texts_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT coalesce(jsonb_typeof(p) = 'array' AND NOT EXISTS (SELECT 1
    FROM jsonb_array_elements(p) e WHERE jsonb_typeof(e) <> 'string'), false)
$$;

CREATE OR REPLACE FUNCTION runtime.plan_gate_facts_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(p) = 'object' AND p ?& ARRAY['base_is_ancestor',
      'remote_base_sha', 'changes_base_sha', 'base_on_remote_base', 'check_files', 'skip_markers',
      'changes_truncated', 'secrets_clean', 'secrets_count'] THEN
    (SELECT bool_and(CASE e.key
        WHEN 'base_is_ancestor' THEN jsonb_typeof(e.value) = 'boolean'
        WHEN 'base_on_remote_base' THEN jsonb_typeof(e.value) = 'boolean'
        WHEN 'changes_truncated' THEN jsonb_typeof(e.value) = 'boolean'
        WHEN 'secrets_clean' THEN jsonb_typeof(e.value) = 'boolean'
        WHEN 'remote_base_sha' THEN jsonb_typeof(e.value) = 'string'
          AND (e.value #>> '{}') ~ '^([0-9a-f]{40})?$'
        WHEN 'changes_base_sha' THEN jsonb_typeof(e.value) = 'string'
          AND (e.value #>> '{}') ~ '^([0-9a-f]{40})?$'
        WHEN 'check_files' THEN runtime.plan_gate_texts_ok(e.value)
        WHEN 'skip_markers' THEN runtime.plan_gate_texts_ok(e.value)
        WHEN 'secrets_count' THEN jsonb_typeof(e.value) = 'number'
          AND e.value::text ~ '^[0-9]{1,9}$'
        ELSE false END) FROM jsonb_each(p) e)
  ELSE false END
$$;

CREATE OR REPLACE FUNCTION runtime.plan_gate_cut(p jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(left(x.e, 300)) ORDER BY x.o), '[]'::jsonb)
  FROM jsonb_array_elements_text(p) WITH ORDINALITY x(e, o) WHERE x.o <= 50
$$;

CREATE OR REPLACE FUNCTION runtime.plan_gate_clause(p_id text, p_ok boolean, p_detail text)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT jsonb_build_object('id', p_id, 'ok', coalesce(p_ok, false), 'detail', p_detail)
$$;

CREATE OR REPLACE FUNCTION runtime.plan_gate_store_clauses(p_plan runtime.plan, p_head text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_tasks integer; v_open integer; v_findings integer; v_none boolean; v_run boolean; v_review boolean;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE t.status <> 'done') INTO v_tasks, v_open
  FROM runtime.plan_task t WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id;
  v_none := EXISTS (SELECT 1 FROM runtime.repo_setting s WHERE s.user_id = p_plan.user_id
    AND s.repo_key = p_plan.repo_key AND s.no_checks);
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

CREATE OR REPLACE FUNCTION runtime.plan_gate_fact_clauses(
  p_plan runtime.plan, p_facts jsonb, p_acked boolean)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_remote text := p_facts->>'remote_base_sha';
  v_local boolean := p_plan.repo_key LIKE 'local:%';
  v_anc boolean := (p_facts->>'base_is_ancestor')::boolean;
  v_on boolean := (p_facts->>'base_on_remote_base')::boolean;
  v_files integer := jsonb_array_length(p_facts->'check_files');
  v_marks integer := jsonb_array_length(p_facts->'skip_markers');
  v_cut boolean := (p_facts->>'changes_truncated')::boolean;
  v_clean boolean := v_files = 0 AND v_marks = 0 AND NOT v_cut;
BEGIN
  RETURN jsonb_build_array(
    runtime.plan_gate_clause('secrets', (p_facts->>'secrets_clean')::boolean,
      CASE WHEN (p_facts->>'secrets_clean')::boolean THEN 'no secret found in the change'
      ELSE format('%s possible secrets found in the change', p_facts->>'secrets_count') END),
    runtime.plan_gate_clause('base', v_anc AND (v_local OR (v_remote <> '' AND v_on)),
      CASE WHEN NOT v_anc THEN 'the plan base is not an ancestor of this commit'
      WHEN NOT v_local AND v_remote = '' THEN 'fetch the base branch, then ship again'
      WHEN NOT v_local AND NOT v_on THEN 'the plan base is not on the remote base ' || left(v_remote, 12)
      WHEN v_remote = '' THEN 'the plan base is an ancestor of this commit'
      ELSE 'the plan base is an ancestor of this commit and the remote base is '
        || left(v_remote, 12) END),
    runtime.plan_gate_clause('approval', NOT p_plan.approval_required OR p_plan.approved_at IS NOT NULL,
      CASE WHEN NOT p_plan.approval_required THEN 'the plan needs no approval'
      WHEN p_plan.approved_at IS NOT NULL THEN 'the user approved the plan'
      ELSE 'the plan waits for the user''s approval' END),
    runtime.plan_gate_clause('check_files', v_clean OR p_acked, CASE WHEN v_clean
      THEN 'no check-defining file changed' WHEN p_acked THEN 'acknowledged by the user'
      ELSE format('%s check-defining files changed, %s test-skip markers added', v_files, v_marks)
        || CASE WHEN v_cut THEN ', the change list was cut' ELSE '' END END));
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_gate_state(p_clauses jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN count(*) FILTER (WHERE c->'ok' <> 'true'::jsonb) = 0 THEN 'passed'
    WHEN bool_and(c->'ok' = 'true'::jsonb OR c->>'id' = 'check_files') THEN 'needs_ack'
    ELSE 'failed' END
  FROM jsonb_array_elements(p_clauses) c
$$;

CREATE OR REPLACE FUNCTION runtime.plan_gate_old_ok(p_plan runtime.plan) RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
BEGIN
  PERFORM runtime.plan_ship_gates(p_plan);
  RETURN true;
EXCEPTION WHEN raise_exception THEN
  RETURN false;
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_gate_ship(p_plan runtime.plan, p_run runtime.verify_run)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_mode text := CASE WHEN p_plan.repo_key LIKE 'local:%' THEN 'local'
    WHEN p_run.args->'has_pr_tool' = 'true'::jsonb THEN 'pr' ELSE 'push-only' END;
BEGIN
  UPDATE runtime.plan p SET status = 'ready_to_ship', ship_mode = v_mode,
    tainted = p.tainted OR p_run.tainted, updated_at = now()
  WHERE p.id = p_plan.id AND p.user_id = p_plan.user_id;
  RETURN v_mode;
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_gate_put(
  p_plan runtime.plan, p_head text, p_remote text, p_state text, p_clauses jsonb, p_files jsonb,
  p_acked boolean)
RETURNS runtime.plan_gate LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE v_row runtime.plan_gate;
BEGIN
  INSERT INTO runtime.plan_gate AS g (plan_id, user_id, commit_sha, remote_base_sha, state, clauses,
    check_files, computed_at, acked_commit, acked_at)
  VALUES (p_plan.id, p_plan.user_id, p_head, p_remote, p_state, p_clauses, p_files, now(), NULL, NULL)
  ON CONFLICT (plan_id) DO UPDATE SET commit_sha = EXCLUDED.commit_sha,
    remote_base_sha = EXCLUDED.remote_base_sha, state = EXCLUDED.state, clauses = EXCLUDED.clauses,
    check_files = EXCLUDED.check_files, computed_at = now(),
    acked_commit = CASE WHEN p_acked THEN g.acked_commit END,
    acked_at = CASE WHEN p_acked THEN g.acked_at END
  WHERE g.user_id = p_plan.user_id
  RETURNING g.* INTO v_row;
  RETURN v_row;
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_gate_request(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, true);
  IF v_plan.status <> 'open' THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  IF NOT runtime.plan_repo_path_ok(p_args->'repo_path') THEN
    RAISE EXCEPTION 'plan_repo_path';
  END IF;
  IF (runtime.agent_requires_gate(v_plan.user_id, v_plan.agent_id)
      OR v_plan.repo_key NOT LIKE 'local:%') AND coalesce(v_plan.branch, '') = '' THEN
    RAISE EXCEPTION 'plan_no_branch';
  END IF;
  RETURN jsonb_build_object('mode', 'runtime', 'run_id', runtime.plan_run_new(v_plan, a, 'gate',
    NULL, NULL, p_args->>'repo_path', jsonb_build_object('has_pr_tool',
      coalesce(p_args->'has_pr_tool' = 'true'::jsonb, false)), '[]'::jsonb));
END $$;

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
  v_clauses := runtime.plan_gate_store_clauses(v_plan, v_run.commit_sha)
    || runtime.plan_gate_fact_clauses(v_plan, p_facts, v_acked);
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
      'commit', v_gate.commit_sha, 'clauses', v_gate.clauses, 'check_files', v_gate.check_files),
    'required', v_required, 'ready', v_mode IS NOT NULL, 'mode', v_mode,
    'force_with_lease', coalesce((SELECT s.force_with_lease FROM runtime.dev_agent_setting s
      WHERE s.user_id = v_plan.user_id AND s.agent_id = v_plan.agent_id), false),
    'plan', runtime.plan_summary(v_plan.id));
END $$;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('agent_requires_gate', 'plan_gate_texts_ok', 'plan_gate_facts_ok',
        'plan_gate_cut', 'plan_gate_clause', 'plan_gate_store_clauses', 'plan_gate_fact_clauses',
        'plan_gate_state', 'plan_gate_old_ok', 'plan_gate_ship', 'plan_gate_put',
        'plan_gate_request', 'plan_gate_finish')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.plan_gate_request(public.ulid, jsonb, boolean)
  TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_gate_finish(public.ulid, jsonb) TO runtime_service;
