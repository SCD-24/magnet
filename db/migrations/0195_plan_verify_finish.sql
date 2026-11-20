-- Owning component: operational-store (agent-runtime's results of a verify run; additive,
-- idempotent).
-- The only door through which a check result with source 'runtime' is written: agent-runtime
-- finishes a running verify run with what each check did, and SQL decides what that means for the
-- plan's tasks. Everything a check prints is repository-controlled data and is stored tainted;
-- the plan_check rows hold only a command the user approved and a summary built here from numbers.
-- 1. Helpers: plain functions owned by runtime_owner, EXECUTE granted to nobody.
-- 2. runtime.plan_verify_finish, SECURITY DEFINER, EXECUTE only for runtime_service.
-- Every function is SET search_path = pg_catalog, runtime, public, pg_temp (pg_temp last) and
-- names every table, type and function of schemas runtime and public schema-qualified; built-in
-- functions and operators resolve in pg_catalog, which comes first.
-- The caller is never an argument: plan_run_lock (0194) takes the user from app.user_id. A refusal
-- is RAISE EXCEPTION (SQLSTATE P0001) whose message is exactly one code.
-- Lock order: the repository's advisory lock 'repo_checks:<user>:<repo_key>', the runtime.plan
-- row FOR UPDATE, the verify_run row FOR UPDATE, then task, check and proposal rows.

-- 1. Helpers. One test of a result: a name of 1..300 characters, an outcome and, when given, a
-- duration; no other key.
CREATE OR REPLACE FUNCTION runtime.plan_verify_test_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(p) = 'object' AND p ?& ARRAY['name', 'outcome'] THEN
    (SELECT bool_and(CASE e.key
        WHEN 'name' THEN runtime.plan_text_ok(e.value, 300)
        WHEN 'outcome' THEN e.value IN ('"passed"', '"failed"', '"skipped"')
        WHEN 'duration_ms' THEN e.value = 'null'::jsonb OR (jsonb_typeof(e.value) = 'number'
          AND e.value::text ~ '^[0-9]{1,9}$')
        ELSE false END) FROM jsonb_each(p) e)
  ELSE false END
$$;

-- One result: one attempt of one check, every field within the limits of runtime.verify_result;
-- exit_code, duration_ms, script_text and script_sha256 may be null, output_tail and tests absent.
-- script_sha256 is also allowed to be the empty string: a script that could not be resolved.
CREATE OR REPLACE FUNCTION runtime.plan_verify_result_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(p) = 'object' AND p ?& ARRAY['check_id', 'attempt', 'tier',
      'command', 'timed_out', 'ran', 'script_changed'] THEN
    (SELECT bool_and(CASE e.key
        WHEN 'check_id' THEN jsonb_typeof(e.value) = 'string'
          AND (e.value #>> '{}') ~ '^[a-z0-9][a-z0-9_-]{0,31}$'
        WHEN 'attempt' THEN e.value IN ('1', '2')
        WHEN 'tier' THEN e.value IN ('"setup"', '"fast"', '"slow"')
        WHEN 'command' THEN runtime.plan_text_ok(e.value, 1000)
        WHEN 'exit_code' THEN e.value = 'null'::jsonb OR (jsonb_typeof(e.value) = 'number'
          AND e.value::text ~ '^-?[0-9]{1,9}$')
        WHEN 'duration_ms' THEN e.value = 'null'::jsonb OR (jsonb_typeof(e.value) = 'number'
          AND e.value::text ~ '^[0-9]{1,9}$')
        WHEN 'timed_out' THEN jsonb_typeof(e.value) = 'boolean'
        WHEN 'ran' THEN jsonb_typeof(e.value) = 'boolean'
        WHEN 'script_changed' THEN jsonb_typeof(e.value) = 'boolean'
        WHEN 'script_text' THEN e.value = 'null'::jsonb OR (jsonb_typeof(e.value) = 'string'
          AND char_length(e.value #>> '{}') <= 16384)
        WHEN 'script_sha256' THEN e.value = 'null'::jsonb OR (jsonb_typeof(e.value) = 'string'
          AND (e.value #>> '{}') ~ '^([0-9a-f]{64})?$')
        WHEN 'output_tail' THEN jsonb_typeof(e.value) = 'string'
        WHEN 'tests' THEN jsonb_typeof(e.value) = 'array' AND NOT EXISTS (SELECT 1
          FROM jsonb_array_elements(e.value) t WHERE NOT runtime.plan_verify_test_ok(t))
        ELSE false END) FROM jsonb_each(p) e)
  ELSE false END
$$;

-- The results as rows. ok: the attempt ran, did not time out, exited 0 and its script did not
-- change. last: the last attempt of its check. flaky: a second attempt that is ok after a first
-- that is not. sha256 is the one computed here from script_text. unresolved: the script could not
-- be resolved (script_sha256 sent as the empty string); it has no hash and is never proposed.
-- Dropped first: its row type gained a column, which CREATE OR REPLACE cannot change in place.
DROP FUNCTION IF EXISTS runtime.plan_verify_rows(jsonb);
CREATE OR REPLACE FUNCTION runtime.plan_verify_rows(p jsonb)
RETURNS TABLE (check_id text, attempt integer, tier text, command text, exit_code integer,
  duration_ms integer, timed_out boolean, ran boolean, script_changed boolean, script_text text,
  sha256 text, output_tail text, tests jsonb, unresolved boolean, ok boolean, last boolean, flaky boolean)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  WITH r AS (
    SELECT e->>'check_id' AS check_id, (e->>'attempt')::integer AS attempt, e->>'tier' AS tier,
      e->>'command' AS command, (e->>'exit_code')::integer AS exit_code,
      (e->>'duration_ms')::integer AS duration_ms, (e->>'timed_out')::boolean AS timed_out,
      (e->>'ran')::boolean AS ran, (e->>'script_changed')::boolean AS script_changed,
      e->>'script_text' AS script_text, runtime.plan_sha256(e->>'script_text') AS sha256,
      left(coalesce(e->>'output_tail', ''), 65536) AS output_tail,
      coalesce(e->'tests', '[]'::jsonb) AS tests, coalesce(e->>'script_sha256' = '', false) AS unresolved
    FROM jsonb_array_elements(p) e),
  k AS (SELECT r.*, r.ran AND NOT r.timed_out AND coalesce(r.exit_code = 0, false)
      AND NOT r.script_changed AS ok FROM r)
  SELECT k.*, k.attempt = max(k.attempt) OVER (PARTITION BY k.check_id),
    k.attempt = 2 AND k.ok AND EXISTS (SELECT 1 FROM k f
      WHERE f.check_id = k.check_id AND f.attempt = 1 AND NOT f.ok)
  FROM k
$$;

-- 'plan_cap' over 34 results; 'plan_invalid' unless p is an array of valid results, one per
-- check and attempt, a second attempt only after a first, and every sha256 sent the one of its
-- script_text (both or neither given), except that an empty sha256 is allowed only with an empty
-- script_text, script_changed true and ran false (an unresolved script, which never ran).
CREATE OR REPLACE FUNCTION runtime.plan_verify_valid(p jsonb) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
BEGIN
  IF jsonb_typeof(p) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  IF jsonb_array_length(p) > 34 THEN RAISE EXCEPTION 'plan_cap'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p) e WHERE NOT runtime.plan_verify_result_ok(e)
              OR NOT coalesce(CASE WHEN e->>'script_sha256' = '' THEN e->>'script_text' = ''
                AND e->'script_changed' = 'true'::jsonb AND e->'ran' = 'false'::jsonb
                ELSE (e->>'script_sha256') IS NOT DISTINCT FROM runtime.plan_sha256(e->>'script_text')
                END, false))
     OR (SELECT count(*) <> count(DISTINCT (e->>'check_id', e->>'attempt'))
         FROM jsonb_array_elements(p) e)
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p) e WHERE e->>'attempt' = '2'
                AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p) f
                  WHERE f->>'check_id' = e->>'check_id' AND f->>'attempt' = '1')) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
END $$;

-- The answer of a run that adds no attempt: the shape of plan_checks_apply (0181) with the
-- current counts of p_ids.
CREATE OR REPLACE FUNCTION runtime.plan_verify_noop(p_plan runtime.plan, p_ids text[])
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT jsonb_build_object('passed', false, 'done', '[]'::jsonb,
    'attempts', coalesce((SELECT jsonb_object_agg(i, (SELECT count(*) FROM runtime.plan_attempt x
        WHERE x.plan_id = p_plan.id AND x.user_id = p_plan.user_id AND x.task_id = i
          AND x.cause = 'verify_failed')) FROM unnest(p_ids) i), '{}'::jsonb),
    'escalate', false, 'plan', runtime.plan_summary(p_plan.id))
$$;

-- For each check whose script changed since it was approved: a pending proposal of the approved
-- check with the new script (none when the script is unresolved), unless one with that hash exists or the repository holds 32 pending.
CREATE OR REPLACE FUNCTION runtime.plan_verify_changed(
  p_run runtime.verify_run, p_key text, p_results jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE c record;
BEGIN
  FOR c IN SELECT DISTINCT ON (r.check_id) r.script_text AS new_text, r.sha256 AS new_sha, k.*
    FROM runtime.plan_verify_rows(p_results) r
    JOIN runtime.repo_check k ON k.user_id = p_run.user_id AND k.repo_key = p_key
      AND k.id = r.check_id
    WHERE r.script_changed AND r.script_text IS NOT NULL AND NOT r.unresolved
    ORDER BY r.check_id, r.attempt DESC
  LOOP
    CONTINUE WHEN (SELECT count(*) FROM runtime.repo_check_proposal x
      WHERE x.user_id = p_run.user_id AND x.repo_key = p_key AND x.state = 'pending') >= 32;
    INSERT INTO runtime.repo_check_proposal (user_id, repo_key, approval_hash, check_id, tier,
      command, script_text, script_sha256, paths, affected_command, report_path, timeout_s, state,
      source, agent_id, plan_id, tainted)
    VALUES (p_run.user_id, p_key, runtime.repo_check_hash(c.tier, c.command, c.new_sha,
        c.affected_command, c.report_path, c.timeout_s), c.id, c.tier, c.command, c.new_text,
      c.new_sha, c.paths, c.affected_command, c.report_path, c.timeout_s, 'pending', 'changed',
      p_run.agent_id, p_run.plan_id, true)
    ON CONFLICT (user_id, repo_key, approval_hash) DO NOTHING;
  END LOOP;
END $$;

-- The summary of a check's last attempt, from numbers only.
CREATE OR REPLACE FUNCTION runtime.plan_verify_summary(
  p_ran boolean, p_changed boolean, p_timed_out boolean, p_flaky boolean, p_exit integer,
  p_ms integer)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN p_changed THEN 'not run: its script changed since it was approved'
    WHEN NOT p_ran THEN 'not run'
    WHEN p_timed_out THEN 'timed out after ' || to_char(coalesce(p_ms, 0) / 1000.0, 'FM9999990.0')
      || ' s'
    WHEN p_flaky THEN 'passed on the second run (flaky)'
    WHEN p_exit = 0 THEN 'passed in ' || to_char(coalesce(p_ms, 0) / 1000.0, 'FM9999990.0') || ' s'
    ELSE 'failed (exit ' || coalesce(p_exit::text, 'none') || ') in '
      || to_char(coalesce(p_ms, 0) / 1000.0, 'FM9999990.0') || ' s' END
$$;

-- One runtime plan_check row of the run.
CREATE OR REPLACE FUNCTION runtime.plan_verify_check(
  p_run runtime.verify_run, p_command text, p_exit integer, p_summary text)
RETURNS void LANGUAGE sql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  INSERT INTO runtime.plan_check (id, plan_id, user_id, scope, wave, commit_sha, command,
    exit_code, summary, source, tainted)
  VALUES (runtime.plan_new_id(), p_run.plan_id, p_run.user_id, p_run.scope, p_run.wave,
    p_run.commit_sha, p_command, p_exit, p_summary, 'runtime', false)
$$;

-- The end of the run: its state, and the answer with what only a runtime run reports.
CREATE OR REPLACE FUNCTION runtime.plan_verify_end(
  p_run runtime.verify_run, p_passed boolean, p_error text, p_out jsonb, p_held text[],
  p_changed jsonb)
RETURNS jsonb LANGUAGE sql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  UPDATE runtime.verify_run r SET state = CASE WHEN p_passed THEN 'passed' ELSE 'failed' END,
    error = p_error, finished_at = now()
  WHERE r.id = p_run.id AND r.user_id = p_run.user_id;
  SELECT p_out || jsonb_build_object('run_passed', p_passed, 'unmerged', to_jsonb(p_held),
    'changed', p_changed)
$$;

-- A zero-check run: the user set the repository to have none. Still set: one runtime row, the
-- tasks pass. Switched off since the request: the run fails 'no_checks_changed', nothing applied.
CREATE OR REPLACE FUNCTION runtime.plan_verify_zero(
  p_run runtime.verify_run, p_plan runtime.plan, p_results jsonb, p_ids text[], p_held text[])
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
BEGIN
  IF jsonb_array_length(p_results) <> 0 THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  IF NOT EXISTS (SELECT 1 FROM runtime.repo_setting s WHERE s.user_id = p_run.user_id
                   AND s.repo_key = p_plan.repo_key AND s.no_checks) THEN
    RETURN runtime.plan_verify_end(p_run, false, 'no_checks_changed',
      runtime.plan_verify_noop(p_plan, p_ids), p_held, '[]'::jsonb);
  END IF;
  PERFORM runtime.plan_verify_check(p_run,
    '(no checks: the user set this repository to have none)', 0, '');
  RETURN runtime.plan_verify_end(p_run, true, NULL, runtime.plan_checks_apply(p_plan,
    ARRAY(SELECT x FROM unnest(p_ids) x WHERE x <> ALL (p_held)), true), p_held, '[]'::jsonb);
END $$;

-- 2. plan_verify_finish -> the answer of plan_checks_apply (0181) || {run_passed, unmerged,
-- changed}: a running verify run gets its results. The tasks are those of the run still started;
-- on a pass the ones p_facts names as unmerged are left started. A run passes when every
-- non-setup check passed, at least one ran, and the setup check passed or did not run. One
-- 'verify_failed' attempt each only when a non-setup check really ran and failed or timed out
-- after a good setup; any other failure adds none.
CREATE OR REPLACE FUNCTION runtime.plan_verify_finish(
  p_run_id public.ulid, p_results jsonb, p_facts jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_run runtime.verify_run := runtime.plan_run_lock(p_run_id, true);
  v_plan runtime.plan;
  v_unmerged jsonb := p_facts->'unmerged_task_ids';
  v_ids text[];
  v_held text[];
  v_passed boolean;
  v_apply boolean;
  v_out jsonb;
BEGIN
  IF v_run.kind <> 'verify' OR v_run.state <> 'running' THEN
    RAISE EXCEPTION 'plan_run_state';
  END IF;
  SELECT p.* INTO v_plan FROM runtime.plan p
  WHERE p.id = v_run.plan_id AND p.user_id = v_run.user_id;
  IF NOT coalesce(jsonb_typeof(v_unmerged) = 'array' AND NOT EXISTS (SELECT 1
       FROM jsonb_array_elements(v_unmerged) u
       WHERE jsonb_typeof(u) <> 'string' OR NOT v_run.task_ids @> jsonb_build_array(u)), false) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  PERFORM runtime.plan_verify_valid(p_results);
  SELECT coalesce(array_agg(x.id ORDER BY x.o), '{}') INTO v_ids
  FROM jsonb_array_elements_text(v_run.task_ids) WITH ORDINALITY x(id, o)
  JOIN runtime.plan_task t ON t.plan_id = v_plan.id AND t.user_id = v_run.user_id
    AND t.id = x.id AND t.status = 'started';
  v_held := ARRAY(SELECT x FROM unnest(v_ids) x WHERE v_unmerged ? x);
  IF v_run.args->'no_checks' = 'true'::jsonb THEN
    RETURN runtime.plan_verify_zero(v_run, v_plan, p_results, v_ids, v_held);
  END IF;
  INSERT INTO runtime.verify_result (run_id, user_id, check_id, attempt, tier, command, exit_code,
    duration_ms, timed_out, ran, flaky, script_changed, output_tail, tainted)
  SELECT v_run.id, v_run.user_id, r.check_id, r.attempt, r.tier, r.command, r.exit_code,
    r.duration_ms, r.timed_out, r.ran, r.flaky, r.script_changed, r.output_tail, true
  FROM runtime.plan_verify_rows(p_results) r;
  INSERT INTO runtime.verify_test (run_id, user_id, check_id, seq, name, duration_ms, outcome)
  SELECT v_run.id, v_run.user_id, r.check_id, t.o, t.e->>'name', (t.e->>'duration_ms')::integer,
    t.e->>'outcome'
  FROM runtime.plan_verify_rows(p_results) r, jsonb_array_elements(r.tests) WITH ORDINALITY t(e, o)
  WHERE r.last AND t.o <= 2000;
  PERFORM runtime.plan_verify_changed(v_run, v_plan.repo_key, p_results);
  PERFORM runtime.plan_verify_check(v_run, r.command, coalesce(r.exit_code, -1),
    runtime.plan_verify_summary(r.ran, r.script_changed, r.timed_out, r.flaky, r.exit_code,
      r.duration_ms))
  FROM runtime.plan_verify_rows(p_results) r WHERE r.last AND r.tier <> 'setup';
  SELECT coalesce(bool_and(r.ok) FILTER (WHERE r.tier <> 'setup'), false)
      AND coalesce(bool_and(r.ok OR NOT (r.ran OR r.script_changed))
        FILTER (WHERE r.tier = 'setup'), true),
    coalesce(bool_and(r.ok) FILTER (WHERE r.tier = 'setup'
        AND (r.ran OR r.script_changed)), true)
      AND coalesce(bool_or(r.tier <> 'setup' AND r.ran
        AND (r.timed_out OR coalesce(r.exit_code <> 0, true))), false)
    INTO v_passed, v_apply
  FROM runtime.plan_verify_rows(p_results) r WHERE r.last;
  IF v_passed THEN
    v_out := runtime.plan_checks_apply(v_plan,
      ARRAY(SELECT x FROM unnest(v_ids) x WHERE x <> ALL (v_held)), true);
  ELSIF v_apply THEN
    v_out := runtime.plan_checks_apply(v_plan, v_ids, false);
  ELSE
    v_out := runtime.plan_verify_noop(v_plan, v_ids);
  END IF;
  RETURN runtime.plan_verify_end(v_run, v_passed, NULL, v_out, v_held,
    (SELECT coalesce(jsonb_agg(DISTINCT r.check_id), '[]'::jsonb)
     FROM runtime.plan_verify_rows(p_results) r WHERE r.script_changed));
END $$;

-- Ownership and grants: every function is owned by runtime_owner and closed to PUBLIC.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('plan_verify_test_ok', 'plan_verify_result_ok', 'plan_verify_rows',
        'plan_verify_valid', 'plan_verify_noop', 'plan_verify_changed', 'plan_verify_summary',
        'plan_verify_check', 'plan_verify_end', 'plan_verify_zero', 'plan_verify_finish')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.plan_verify_finish(public.ulid, jsonb, jsonb) TO runtime_service;
