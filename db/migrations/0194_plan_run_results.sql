-- Owning component: operational-store (agent-runtime's results of a check run; additive, idempotent).
-- The only doors from agent-runtime to a requested run: it starts it, fails it, or finishes a
-- resolve run with the scripts it resolved in the VM. Script text is repository-controlled data,
-- so every proposal filed here is tainted.
-- 1. Helpers: plain functions owned by runtime_owner, EXECUTE granted to nobody.
-- 2. runtime.plan_run_start, runtime.plan_run_fail and runtime.plan_checks_finish, SECURITY
--    DEFINER, EXECUTE only for runtime_service.
-- Every function is SET search_path = pg_catalog, runtime, public, pg_temp (pg_temp last) and
-- names every table, type and function of schemas runtime and public schema-qualified; built-in
-- functions and operators resolve in pg_catalog, which comes first.
-- The caller is never an argument: the user is app.user_id, and a run that is not that user's is
-- 'plan_run_unknown'. A refusal is RAISE EXCEPTION (SQLSTATE P0001) whose message is exactly one
-- code.
-- Lock order: the repository's advisory lock 'repo_checks:<user>:<repo_key>' (finish only), the
-- runtime.plan row FOR UPDATE, the verify_run row FOR UPDATE, then check and proposal rows.

-- 1. Helpers. The sha256 of a script text, as hex.
CREATE OR REPLACE FUNCTION runtime.plan_sha256(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT encode(sha256(convert_to(p, 'UTF8')), 'hex')
$$;

-- The run p_run_id of the caller's user, locked in the order above; 'plan_run_unknown' without a
-- user or for a run of another user. p_advisory takes the repository's advisory lock first.
CREATE OR REPLACE FUNCTION runtime.plan_run_lock(p_run_id public.ulid, p_advisory boolean)
RETURNS runtime.verify_run LANGUAGE plpgsql
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_plan public.ulid;
  v_key text;
  v_run runtime.verify_run;
BEGIN
  IF coalesce(v_user, '') = '' THEN RAISE EXCEPTION 'plan_run_unknown'; END IF;
  SELECT r.plan_id, p.repo_key INTO v_plan, v_key
  FROM runtime.verify_run r JOIN runtime.plan p ON p.id = r.plan_id AND p.user_id = v_user
  WHERE r.id = p_run_id AND r.user_id = v_user;
  IF v_plan IS NULL THEN RAISE EXCEPTION 'plan_run_unknown'; END IF;
  IF p_advisory THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('repo_checks:' || v_user || ':' || v_key, 0));
  END IF;
  PERFORM 1 FROM runtime.plan p WHERE p.id = v_plan AND p.user_id = v_user FOR UPDATE;
  SELECT r.* INTO v_run FROM runtime.verify_run r
  WHERE r.id = p_run_id AND r.user_id = v_user FOR UPDATE;
  IF v_run.id IS NULL THEN RAISE EXCEPTION 'plan_run_unknown'; END IF;
  RETURN v_run;
END $$;

-- Whether p_resolved is an array of {id, script_text, script_sha256}, no other key, a script of at
-- most 16384 characters whose sha256 is the one sent (or, for a script the runtime could not
-- resolve, an empty script_text and an empty script_sha256), the ids distinct and exactly those of
-- the checks in p_args (the bare array a resolve run holds, 0193).
CREATE OR REPLACE FUNCTION runtime.plan_resolved_ok(p_args jsonb, p_resolved jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(p_resolved) = 'array' AND jsonb_typeof(p_args) = 'array' THEN
    NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_resolved) s WHERE NOT coalesce(
        jsonb_typeof(s) = 'object' AND s ?& ARRAY['id', 'script_text', 'script_sha256']
        AND (SELECT count(*) FROM jsonb_object_keys(s)) = 3
        AND jsonb_typeof(s->'id') = 'string' AND jsonb_typeof(s->'script_text') = 'string'
        AND char_length(s->>'script_text') <= 16384 AND jsonb_typeof(s->'script_sha256') = 'string'
        AND (s->>'script_sha256' = runtime.plan_sha256(s->>'script_text')
          OR (s->>'script_sha256' = '' AND s->>'script_text' = '')), false))
    AND (SELECT count(*) = count(DISTINCT s->>'id') FROM jsonb_array_elements(p_resolved) s)
    AND (SELECT array_agg(s->>'id' ORDER BY s->>'id') FROM jsonb_array_elements(p_resolved) s)
      IS NOT DISTINCT FROM
      (SELECT array_agg(e->>'id' ORDER BY e->>'id') FROM jsonb_array_elements(p_args) e)
  ELSE false END
$$;

-- 2. plan_run_start -> {state, commit, started_at}: agent-runtime took a requested run and checked
-- out p_commit. A second start of a running run changes nothing and answers the stored commit.
CREATE OR REPLACE FUNCTION runtime.plan_run_start(p_run_id public.ulid, p_commit text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE v_run runtime.verify_run := runtime.plan_run_lock(p_run_id, false);
BEGIN
  IF coalesce(p_commit !~ '^[0-9a-f]{40}$', true) THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  IF v_run.state = 'requested' THEN
    UPDATE runtime.verify_run r SET state = 'running', commit_sha = p_commit, started_at = now()
    WHERE r.id = v_run.id AND r.user_id = v_run.user_id
    RETURNING r.* INTO v_run;
  ELSIF v_run.state <> 'running' THEN
    RAISE EXCEPTION 'plan_run_state';
  END IF;
  RETURN jsonb_build_object('state', v_run.state, 'commit', v_run.commit_sha,
    'started_at', v_run.started_at);
END $$;

-- plan_run_fail: a requested or running run becomes failed or lost with the error (cut to 100
-- characters); a finished run is left alone. No task and no attempt changes.
CREATE OR REPLACE FUNCTION runtime.plan_run_fail(p_run_id public.ulid, p_state text, p_error text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE v_run runtime.verify_run := runtime.plan_run_lock(p_run_id, false);
BEGIN
  IF coalesce(p_state NOT IN ('failed', 'lost'), true) THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  UPDATE runtime.verify_run r SET state = p_state, error = left(p_error, 100), finished_at = now()
  WHERE r.id = v_run.id AND r.user_id = v_run.user_id AND r.state IN ('requested', 'running');
END $$;

-- plan_checks_finish -> {proposed, pending, approved, rejected, script_unresolved} (check ids, in
-- the order of the run's args): a running resolve run gets the resolved scripts of its checks. A
-- check whose script_sha256 is the empty string could not be resolved (its script_text is then
-- empty too; an empty hash with a text is 'plan_invalid'): it is listed in script_unresolved,
-- never proposed, classified or bound to a hash, and nothing is written for it. A check whose
-- approval hash is that of the approved check of its id is approved; one whose hash was rejected
-- or is pending stays so; any other is filed as a pending proposal, 'plan_cap' when the
-- repository already holds 32. A check whose hash is held by an approved check or a proposal of
-- another check id (or by an earlier check of the run) is 'plan_invalid': a hash covers no id.
-- The run passes.
CREATE OR REPLACE FUNCTION runtime.plan_checks_finish(p_run_id public.ulid, p_resolved jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_run runtime.verify_run := runtime.plan_run_lock(p_run_id, true);
  v_key text;
  v_class text;
  v_out jsonb := jsonb_build_object('proposed', '[]'::jsonb, 'pending', '[]'::jsonb,
    'approved', '[]'::jsonb, 'rejected', '[]'::jsonb, 'script_unresolved', '[]'::jsonb);
  c record;
BEGIN
  IF v_run.kind <> 'resolve' OR v_run.state <> 'running' THEN
    RAISE EXCEPTION 'plan_run_state';
  END IF;
  IF NOT runtime.plan_resolved_ok(v_run.args, p_resolved) THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  SELECT p.repo_key INTO v_key FROM runtime.plan p
  WHERE p.id = v_run.plan_id AND p.user_id = v_run.user_id;
  FOR c IN SELECT a.e, s->>'script_text' AS script_text, s->>'script_sha256' AS sha,
      runtime.repo_check_hash(a.e->>'tier', a.e->>'command', s->>'script_sha256',
        a.e->>'affected_command', a.e->>'report_path', (a.e->>'timeout_s')::integer) AS hash
    FROM jsonb_array_elements(v_run.args) WITH ORDINALITY a(e, o)
    JOIN jsonb_array_elements(p_resolved) s ON s->>'id' = a.e->>'id'
    ORDER BY a.o
  LOOP
    v_class := NULL;
    IF c.sha = '' THEN
      v_out := jsonb_set(v_out, ARRAY['script_unresolved'],
        (v_out->'script_unresolved') || to_jsonb(c.e->>'id'));
      CONTINUE;
    END IF;
    IF EXISTS (SELECT 1 FROM runtime.repo_check k WHERE k.user_id = v_run.user_id
                 AND k.repo_key = v_key AND k.approval_hash = c.hash AND k.id <> c.e->>'id')
       OR EXISTS (SELECT 1 FROM runtime.repo_check_proposal r WHERE r.user_id = v_run.user_id
                 AND r.repo_key = v_key AND r.approval_hash = c.hash
                 AND r.check_id <> c.e->>'id') THEN
      RAISE EXCEPTION 'plan_invalid';
    END IF;
    IF EXISTS (SELECT 1 FROM runtime.repo_check k WHERE k.user_id = v_run.user_id
                 AND k.repo_key = v_key AND k.id = c.e->>'id' AND k.approval_hash = c.hash) THEN
      v_class := 'approved';
    ELSE
      SELECT r.state INTO v_class FROM runtime.repo_check_proposal r
      WHERE r.user_id = v_run.user_id AND r.repo_key = v_key AND r.approval_hash = c.hash;
    END IF;
    IF v_class IS NULL THEN
      IF (SELECT count(*) FROM runtime.repo_check_proposal r WHERE r.user_id = v_run.user_id
            AND r.repo_key = v_key AND r.state = 'pending') >= 32 THEN
        RAISE EXCEPTION 'plan_cap';
      END IF;
      INSERT INTO runtime.repo_check_proposal (user_id, repo_key, approval_hash, check_id, tier,
        command, script_text, script_sha256, paths, affected_command, report_path, timeout_s,
        state, source, agent_id, plan_id, tainted)
      VALUES (v_run.user_id, v_key, c.hash, c.e->>'id', c.e->>'tier', c.e->>'command',
        c.script_text, c.sha, coalesce(c.e->'paths', '[]'::jsonb), c.e->>'affected_command',
        c.e->>'report_path', (c.e->>'timeout_s')::integer, 'pending', 'proposed', v_run.agent_id,
        v_run.plan_id, true)
      ON CONFLICT (user_id, repo_key, approval_hash) DO NOTHING;
      v_class := 'proposed';
    END IF;
    v_out := jsonb_set(v_out, ARRAY[v_class], (v_out->v_class) || to_jsonb(c.e->>'id'));
  END LOOP;
  UPDATE runtime.verify_run r SET state = 'passed', finished_at = now()
  WHERE r.id = v_run.id AND r.user_id = v_run.user_id;
  RETURN v_out;
END $$;

-- Ownership and grants: every function is owned by runtime_owner and closed to PUBLIC.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('plan_sha256', 'plan_run_lock', 'plan_resolved_ok', 'plan_run_start',
        'plan_run_fail', 'plan_checks_finish')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
-- runtime.repo_check_hash (0192) was left owned by the migrating role, so runtime_owner, which
-- runs the functions here, could not call it; it gets the owner of every other helper.
ALTER FUNCTION runtime.repo_check_hash(text, text, text, text, text, integer) OWNER TO runtime_owner;
GRANT EXECUTE ON FUNCTION runtime.plan_run_start(public.ulid, text) TO runtime_service;
GRANT EXECUTE ON FUNCTION runtime.plan_run_fail(public.ulid, text, text) TO runtime_service;
GRANT EXECUTE ON FUNCTION runtime.plan_checks_finish(public.ulid, jsonb) TO runtime_service;
