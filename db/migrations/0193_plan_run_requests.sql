-- Owning component: operational-store (the worker's requests for a check run; additive, idempotent).
-- The only doors from the agent worker to a check run: it asks, SQL decides, and a
-- runtime.verify_run row in state 'requested' is what agent-runtime later picks up. The worker
-- never supplies script text: the runtime resolves it in the VM.
-- 1. Helpers: plain functions owned by runtime_owner, EXECUTE granted to nobody.
-- 2. runtime.plan_verify_request and runtime.plan_checks_request, SECURITY DEFINER, EXECUTE only
--    for agent_worker_plan.
-- Every function is SET search_path = pg_catalog, runtime, public, pg_temp (pg_temp last) and
-- names every table, type and function of schemas runtime and public schema-qualified; built-in
-- functions and operators resolve in pg_catalog, which comes first.
-- The caller is never an argument: plan_actor (0179) derives the user from app.user_id, the agent
-- and the taint from the task. A refusal is RAISE EXCEPTION (SQLSTATE P0001) whose message is
-- exactly one plan error code.
-- Lock order: the runtime.plan row FOR UPDATE (plan_load), then verify_run rows.

-- 1. Helpers. Whether p is a JSON string that is a repository path: `~/` then one or more
-- segments joined by single `/`, none empty, `.` or `..`, no backslash, whitespace, control
-- character, `:` or `,`, at most 1024 bytes in all (the rule of verify_run.repo_path, 0192).
CREATE OR REPLACE FUNCTION runtime.plan_repo_path_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT coalesce(jsonb_typeof(p) = 'string'
    AND (p #>> '{}') ~ '^~/[^/\\[:space:][:cntrl:]:,]+(/[^/\\[:space:][:cntrl:]:,]+)*$'
    AND (p #>> '{}') !~ '(^|/)\.{1,2}(/|$)'
    AND octet_length(p #>> '{}') <= 1024, false)
$$;

-- One proposed check: id, tier and command, and when given paths, affected_command (or null),
-- report_path (or null) and timeout_s, each within the limits of runtime.repo_check; no other key.
CREATE OR REPLACE FUNCTION runtime.plan_run_check_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(p) = 'object' AND p ?& ARRAY['id', 'tier', 'command'] THEN
    (SELECT bool_and(CASE e.key
        WHEN 'id' THEN jsonb_typeof(e.value) = 'string'
          AND (e.value #>> '{}') ~ '^[a-z0-9][a-z0-9_-]{0,31}$'
        WHEN 'tier' THEN e.value IN ('"setup"', '"fast"', '"slow"')
        WHEN 'command' THEN runtime.plan_text_ok(e.value, 1000)
        WHEN 'paths' THEN CASE WHEN jsonb_typeof(e.value) = 'array'
            AND jsonb_array_length(e.value) <= 32 THEN NOT EXISTS (SELECT 1
              FROM jsonb_array_elements(e.value) x WHERE NOT runtime.plan_text_ok(x, 300))
          ELSE false END
        WHEN 'affected_command' THEN e.value = 'null'::jsonb
          OR runtime.plan_text_ok(e.value, 1000)
        WHEN 'report_path' THEN e.value = 'null'::jsonb
          OR (runtime.plan_text_ok(e.value, 300) AND (e.value #>> '{}') !~ '[\\[:cntrl:]]'
            AND (e.value #>> '{}') !~ '^/' AND (e.value #>> '{}') !~ '(^|/)\.\.(/|$)')
        WHEN 'timeout_s' THEN CASE WHEN jsonb_typeof(e.value) = 'number'
            AND e.value::text ~ '^[1-9][0-9]{0,3}$' THEN (e.value::text)::integer <= 7200
          ELSE false END
        ELSE false END) FROM jsonb_each(p) e)
  ELSE false END
$$;

-- A new requested run of the plan, its id returned. First every run of the plan still requested
-- or running after 8 hours is lost; 'plan_run_active' while a live run remains. After the insert
-- only the newest 20 finished runs of the plan are kept (results and tests go with a run).
CREATE OR REPLACE FUNCTION runtime.plan_run_new(
  p_plan runtime.plan, a runtime.plan_caller, p_kind text, p_scope text, p_wave integer,
  p_repo_path text, p_args jsonb, p_task_ids jsonb)
RETURNS public.ulid LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE v_id public.ulid := runtime.plan_new_id();
BEGIN
  UPDATE runtime.verify_run r SET state = 'lost', error = 'expired', finished_at = now()
  WHERE r.plan_id = p_plan.id AND r.user_id = a.user_id AND r.state IN ('requested', 'running')
    AND r.created_at < now() - interval '8 hours';
  IF EXISTS (SELECT 1 FROM runtime.verify_run r WHERE r.plan_id = p_plan.id
               AND r.user_id = a.user_id AND r.state IN ('requested', 'running')) THEN
    RAISE EXCEPTION 'plan_run_active';
  END IF;
  BEGIN
    INSERT INTO runtime.verify_run (id, user_id, agent_id, plan_id, kind, scope, wave, repo_path,
      rerun_id, state, args, requested_task_id, task_ids, tainted)
    VALUES (v_id, a.user_id, a.agent_id, p_plan.id, p_kind, p_scope, p_wave, p_repo_path,
      runtime.plan_new_id(), 'requested', p_args, a.task_id, p_task_ids, a.tainted);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'plan_run_active';
  END;
  DELETE FROM runtime.verify_run r
  WHERE r.plan_id = p_plan.id AND r.user_id = a.user_id
    AND r.state NOT IN ('requested', 'running')
    AND r.id NOT IN (SELECT x.id FROM runtime.verify_run x
      WHERE x.plan_id = p_plan.id AND x.user_id = a.user_id
        AND x.state NOT IN ('requested', 'running')
      ORDER BY x.created_at DESC, x.id DESC LIMIT 20);
  RETURN v_id;
END $$;

-- 2. plan_verify_request -> {mode: 'runtime', run_id} or {mode: 'self'}: the lead asks for the
-- verify of the started tasks of one wave or of the plan. 'plan_branch_unmerged' first when one
-- of them has a sub-agent worktree still to be merged (as plan_record_checks, 0191). Then:
-- the user set no checks for the repository -> a run with args {no_checks: true}; an approved
-- check of any tier, on or off -> a run, which needs the plan branch; a pending proposal ->
-- 'plan_checks_pending'; else the lead runs the checks itself and nothing is written. A run
-- holds the ids of the tasks in scope at request time.
CREATE OR REPLACE FUNCTION runtime.plan_verify_request(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_wave integer;
  v_ids text[];
  v_args jsonb;
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, true);
  IF v_plan.status <> 'open' THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  IF NOT coalesce(p_args->>'scope' = 'plan' OR (p_args->>'scope' = 'wave'
       AND jsonb_typeof(p_args->'wave') = 'number' AND (p_args->'wave')::text ~ '^[1-8]$'),
       false) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF p_args->>'scope' = 'wave' THEN v_wave := (p_args->>'wave')::integer; END IF;
  SELECT coalesce(array_agg(t.id ORDER BY t.wave, t.position, t.id), '{}') INTO v_ids
  FROM runtime.plan_task t WHERE t.plan_id = v_plan.id AND t.user_id = a.user_id
    AND t.status = 'started' AND (v_wave IS NULL OR t.wave = v_wave);
  IF EXISTS (SELECT 1 FROM unnest(v_ids) x
             WHERE runtime.plan_task_unmerged(v_plan.id, a.user_id, x)) THEN
    RAISE EXCEPTION 'plan_branch_unmerged';
  END IF;
  IF EXISTS (SELECT 1 FROM runtime.repo_setting s WHERE s.user_id = a.user_id
               AND s.repo_key = v_plan.repo_key AND s.no_checks) THEN
    v_args := jsonb_build_object('no_checks', true);
  ELSIF EXISTS (SELECT 1 FROM runtime.repo_check k WHERE k.user_id = a.user_id
                  AND k.repo_key = v_plan.repo_key) THEN
    v_args := '{}'::jsonb;
  ELSIF EXISTS (SELECT 1 FROM runtime.repo_check_proposal r WHERE r.user_id = a.user_id
                  AND r.repo_key = v_plan.repo_key AND r.state = 'pending') THEN
    RAISE EXCEPTION 'plan_checks_pending';
  ELSE
    RETURN jsonb_build_object('mode', 'self');
  END IF;
  IF NOT runtime.plan_repo_path_ok(p_args->'repo_path') THEN
    RAISE EXCEPTION 'plan_repo_path';
  END IF;
  IF NOT (v_args ? 'no_checks') AND coalesce(v_plan.branch, '') = '' THEN
    RAISE EXCEPTION 'plan_no_branch';
  END IF;
  RETURN jsonb_build_object('mode', 'runtime', 'run_id', runtime.plan_run_new(v_plan, a, 'verify',
    p_args->>'scope', v_wave, p_args->>'repo_path', v_args, to_jsonb(v_ids)));
END $$;

-- plan_checks_request -> {run_id}: the lead proposes 1..16 checks for the repository of the plan
-- (distinct ids, at most one of tier setup), and a resolve run is filed for agent-runtime. Its
-- args are the checks, each with timeout_s defaulted by tier. 'plan_invalid' for a bad shape,
-- 'plan_cap' over 16 checks or over one setup check. Two checks with the same tier, command,
-- affected_command, report_path and timeout_s are 'plan_invalid': the approval hash would be
-- the same for both (0192), so only one of them could ever be stored or approved.
CREATE OR REPLACE FUNCTION runtime.plan_checks_request(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_checks jsonb := p_args->'checks';
  v_out jsonb;
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, true);
  IF v_plan.status <> 'open' THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  IF jsonb_typeof(v_checks) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  IF jsonb_array_length(v_checks) > 16 THEN RAISE EXCEPTION 'plan_cap'; END IF;
  IF jsonb_array_length(v_checks) = 0
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_checks) e
                WHERE NOT runtime.plan_run_check_ok(e))
     OR (SELECT count(*) <> count(DISTINCT e->>'id') FROM jsonb_array_elements(v_checks) e) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(v_checks) e WHERE e->>'tier' = 'setup') > 1 THEN
    RAISE EXCEPTION 'plan_cap';
  END IF;
  IF NOT runtime.plan_repo_path_ok(p_args->'repo_path') THEN
    RAISE EXCEPTION 'plan_repo_path';
  END IF;
  SELECT jsonb_agg(e || jsonb_build_object('timeout_s', coalesce((e->>'timeout_s')::integer,
      CASE e->>'tier' WHEN 'setup' THEN 900 WHEN 'fast' THEN 600 ELSE 3600 END)) ORDER BY o)
    INTO v_out
  FROM jsonb_array_elements(v_checks) WITH ORDINALITY AS x(e, o);
  IF (SELECT count(*) <> count(DISTINCT jsonb_build_array(e->>'tier', e->>'command',
        coalesce(e->>'affected_command', ''), coalesce(e->>'report_path', ''), e->>'timeout_s'))
      FROM jsonb_array_elements(v_out) e) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  RETURN jsonb_build_object('run_id', runtime.plan_run_new(v_plan, a, 'resolve', NULL, NULL,
    p_args->>'repo_path', v_out, '[]'::jsonb));
END $$;

-- Ownership and grants: every function is owned by runtime_owner and closed to PUBLIC.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('plan_repo_path_ok', 'plan_run_check_ok', 'plan_run_new',
        'plan_verify_request', 'plan_checks_request')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.plan_verify_request(public.ulid, jsonb, boolean)
  TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_checks_request(public.ulid, jsonb, boolean)
  TO agent_worker_plan;
