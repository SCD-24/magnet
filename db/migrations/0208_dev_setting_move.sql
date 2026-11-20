-- Owning component: operational-store (the one-time move of the development settings into
-- runtime.dev_setting (0207), set D's writers on the store and its gate readers on the store;
-- additive, idempotent).
-- A. The move, once, in this transaction: every row of runtime.dev_agent_setting gives one store
--    row require_gate with its value, TRUE OR FALSE (an agent whose user switched the gate off keeps
--    it off, also under a later user-level require_gate true), and one row force_with_lease only
--    when that column is TRUE (false is the default, not copied). Every row of runtime.repo_setting
--    gives one row no_checks of scope 'repo'; every row of runtime.dev_user_setting gives the user
--    rows follow_up and follow_up_days. Each copy is INSERT ... ON CONFLICT DO NOTHING, so a second
--    run, or a run after a user changed a store value, changes nothing. FORCE ROW LEVEL SECURITY is
--    lifted on the four tables only for the copy (the migrator has no app.user_id, so the mirror
--    triggers of 0207 do nothing) and restored in this same transaction. A NOTICE gives the counts.
-- B. runtime.repo_setting_set (0196), runtime.dev_agent_setting_set (0200) and
--    runtime.dev_user_setting_set (0205) replaced: they write the store; the mirror of 0207 writes
--    the old table, which each reads back and returns as before. Signatures, refusals, owner and
--    grants (platform_api_plans only) are unchanged.
-- C. runtime.dev_setting_put, SECURITY DEFINER, EXECUTE only for platform_api_plans: the user sets
--    and clears keys of one scope. It does not check a value's kind or range: the Platform API
--    does, and the readers of 0207 read a bad value as the default. Refusals: setting_invalid,
--    setting_scope, setting_cap.
-- D. runtime.agent_requires_gate (0199) replaced: it reads the store (the agent row, else the
--    user row, else false).
-- E. runtime.plan_gate_finish (0199) replaced: only its answer's force_with_lease reads the store.
-- Plain helpers are owned by runtime_owner, closed to PUBLIC and granted to nobody. SECURITY
-- DEFINER functions are owned by runtime_owner, closed to PUBLIC and granted to exactly the role
-- named. Every function is SET search_path = pg_catalog, runtime, public, pg_temp (pg_temp last)
-- and names every table, type and function schema-qualified. The user is never an argument of a
-- SECURITY DEFINER function: it is app.user_id, and every statement carries it.
-- Lock order in a function: the key advisory lock, then the agent limit lock, then the
-- runtime.plan row FOR UPDATE, then the verify_run row, then child rows. Reading runtime.dev_setting
-- takes no row lock.
-- Deploy: the first statement sets lock_timeout to 5s. The move then takes ACCESS EXCLUSIVE on
-- runtime.dev_agent_setting, runtime.dev_user_setting, runtime.repo_setting and
-- runtime.dev_setting, in that order, until the end of the transaction. A set D function that
-- holds a row or table lock on one of the four tables or on a runtime.plan row and then needs
-- another CAN cross with this lock: it waits behind it, or the two deadlock. The timeout turns a
-- long wait into a clean failure. On a lock timeout or a deadlock error nothing has changed; run
-- the migration again (it is idempotent).
SET LOCAL lock_timeout = '5s';

-- A. The move.
LOCK TABLE runtime.dev_agent_setting, runtime.dev_user_setting, runtime.repo_setting,
  runtime.dev_setting IN ACCESS EXCLUSIVE MODE;

ALTER TABLE runtime.dev_agent_setting NO FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.dev_user_setting NO FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.repo_setting NO FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.dev_setting NO FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  v_agent bigint;
  v_lease bigint;
  v_repo bigint;
  v_user bigint;
BEGIN
  INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  SELECT s.user_id, 'agent', s.agent_id::text, 'require_gate', to_jsonb(s.require_gate)
  FROM runtime.dev_agent_setting s
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_agent = ROW_COUNT;
  INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  SELECT s.user_id, 'agent', s.agent_id::text, 'force_with_lease', 'true'::jsonb
  FROM runtime.dev_agent_setting s WHERE s.force_with_lease
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_lease = ROW_COUNT;
  INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  SELECT s.user_id, 'repo', s.repo_key, 'no_checks', to_jsonb(s.no_checks)
  FROM runtime.repo_setting s
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_repo = ROW_COUNT;
  INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  SELECT s.user_id, 'user', '', k.key, k.value
  FROM runtime.dev_user_setting s
  CROSS JOIN LATERAL (VALUES ('follow_up', to_jsonb(s.follow_up)),
    ('follow_up_days', to_jsonb(s.follow_up_days))) k(key, value)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_user = ROW_COUNT;
  RAISE NOTICE 'dev settings moved: % agent rows, % repo rows, % user rows',
    v_agent + v_lease, v_repo, v_user;
END $$;

ALTER TABLE runtime.dev_agent_setting FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.dev_user_setting FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.repo_setting FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.dev_setting FORCE ROW LEVEL SECURITY;

-- B1. repo_setting_set -> the setting row: whether the user said the repository has no checks.
CREATE OR REPLACE FUNCTION runtime.repo_setting_set(p_repo_key text, p_no_checks boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := runtime.repo_check_lock(p_repo_key);
  v_row runtime.repo_setting;
BEGIN
  IF p_no_checks IS NULL THEN RAISE EXCEPTION 'check_invalid' USING ERRCODE = 'P0001'; END IF;
  INSERT INTO runtime.dev_setting AS s (user_id, scope, scope_id, key, value, updated_at)
  VALUES (v_user, 'repo', p_repo_key, 'no_checks', to_jsonb(p_no_checks), now())
  ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE
    SET value = EXCLUDED.value, updated_at = now()
  WHERE s.user_id = v_user;
  SELECT s.* INTO v_row FROM runtime.repo_setting s
  WHERE s.user_id = v_user AND s.repo_key = p_repo_key;
  RETURN to_jsonb(v_row);
END $$;
ALTER FUNCTION runtime.repo_setting_set(text, boolean) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.repo_setting_set(text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.repo_setting_set(text, boolean) TO platform_api_plans;

-- B2. dev_agent_setting_set -> the setting row. NULL leaves a field as it is (false for a new row,
-- with no store row: the user row, else the default, applies).
CREATE OR REPLACE FUNCTION runtime.dev_agent_setting_set(
  p_agent_id public.ulid, p_require_gate boolean, p_force_with_lease boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_row runtime.dev_agent_setting;
BEGIN
  IF coalesce(v_user, '') = '' THEN RAISE EXCEPTION 'plan_not_found' USING ERRCODE = 'P0001'; END IF;
  IF p_agent_id IS NULL THEN RAISE EXCEPTION 'plan_invalid' USING ERRCODE = 'P0001'; END IF;
  INSERT INTO runtime.dev_setting AS s (user_id, scope, scope_id, key, value, updated_at)
  SELECT v_user, 'agent', p_agent_id, k.key, to_jsonb(k.v), now()
  FROM (VALUES ('require_gate', p_require_gate), ('force_with_lease', p_force_with_lease)) k(key, v)
  WHERE k.v IS NOT NULL
  ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE
    SET value = EXCLUDED.value, updated_at = now()
  WHERE s.user_id = v_user;
  INSERT INTO runtime.dev_agent_setting AS s (user_id, agent_id, updated_at)
  VALUES (v_user, p_agent_id, now())
  ON CONFLICT (user_id, agent_id) DO UPDATE SET updated_at = now()
  WHERE s.user_id = v_user
  RETURNING s.* INTO v_row;
  RETURN to_jsonb(v_row);
END $$;
ALTER FUNCTION runtime.dev_agent_setting_set(public.ulid, boolean, boolean) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.dev_agent_setting_set(public.ulid, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.dev_agent_setting_set(public.ulid, boolean, boolean)
  TO platform_api_plans;

-- B3. dev_user_setting_set -> the setting row. NULL leaves a field as it is (on and 7 days for a
-- new row); days outside 1..30: 'plan_invalid'.
CREATE OR REPLACE FUNCTION runtime.dev_user_setting_set(p_follow_up boolean, p_follow_up_days integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_row runtime.dev_user_setting;
BEGIN
  IF coalesce(v_user, '') = '' THEN RAISE EXCEPTION 'plan_not_found' USING ERRCODE = 'P0001'; END IF;
  IF p_follow_up_days NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION 'plan_invalid' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO runtime.dev_setting AS s (user_id, scope, scope_id, key, value, updated_at)
  SELECT v_user, 'user', '', k.key, k.v, now()
  FROM (VALUES ('follow_up', to_jsonb(p_follow_up)),
    ('follow_up_days', to_jsonb(p_follow_up_days))) k(key, v)
  WHERE k.v IS NOT NULL
  ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE
    SET value = EXCLUDED.value, updated_at = now()
  WHERE s.user_id = v_user;
  INSERT INTO runtime.dev_user_setting AS s (user_id, updated_at)
  VALUES (v_user, now())
  ON CONFLICT (user_id) DO UPDATE SET updated_at = now()
  WHERE s.user_id = v_user
  RETURNING s.* INTO v_row;
  RETURN to_jsonb(v_row);
END $$;
ALTER FUNCTION runtime.dev_user_setting_set(boolean, integer) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.dev_user_setting_set(boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.dev_user_setting_set(boolean, integer) TO platform_api_plans;

-- C. dev_setting_put -> {scope, scope_id, values}: p_set (an object) is upserted, then the keys
-- of p_clear (an array) are deleted, together 1..32 keys. Scope 'user' has scope id '', 'agent'
-- an agent id (the Platform API checked it is the caller's), 'repo' a repo key of 1..600
-- characters. Scope 'repo' takes only no_checks; a user-only key is refused at scope 'agent'.
-- More than 64 rows in the scope afterwards: 'setting_cap'. The scope's advisory lock first.
CREATE OR REPLACE FUNCTION runtime.dev_setting_put(
  p_scope text, p_scope_id text, p_set jsonb, p_clear jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_keys text[];
  v_values jsonb;
  v_over boolean;
BEGIN
  IF coalesce(v_user, '') = '' THEN
    RAISE EXCEPTION 'setting_invalid' USING ERRCODE = 'P0001';
  END IF;
  IF NOT coalesce(CASE p_scope WHEN 'user' THEN p_scope_id = ''
      WHEN 'agent' THEN p_scope_id ~ '^[0-9A-HJKMNP-TV-Z]{26}$'
      WHEN 'repo' THEN char_length(p_scope_id) BETWEEN 1 AND 600 END, false) THEN
    RAISE EXCEPTION 'setting_scope' USING ERRCODE = 'P0001';
  END IF;
  IF coalesce(jsonb_typeof(p_set), '') <> 'object' OR coalesce(jsonb_typeof(p_clear), '') <> 'array'
  THEN
    RAISE EXCEPTION 'setting_invalid' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_clear) e WHERE jsonb_typeof(e) <> 'string')
      OR EXISTS (SELECT 1 FROM jsonb_each(p_set) e WHERE pg_column_size(e.value) > 20000) THEN
    RAISE EXCEPTION 'setting_invalid' USING ERRCODE = 'P0001';
  END IF;
  v_keys := ARRAY(SELECT jsonb_object_keys(p_set)
    UNION ALL SELECT jsonb_array_elements_text(p_clear));
  IF cardinality(v_keys) NOT BETWEEN 1 AND 32
      OR EXISTS (SELECT 1 FROM unnest(v_keys) k WHERE k !~ '^[a-z][a-z0-9_]{1,40}$') THEN
    RAISE EXCEPTION 'setting_invalid' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_keys) k WHERE (p_scope = 'repo' AND k <> 'no_checks')
      OR (p_scope = 'agent' AND runtime.dev_setting_user_only(k))) THEN
    RAISE EXCEPTION 'setting_scope' USING ERRCODE = 'P0001';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('dev_setting:' || v_user || ':' || p_scope || ':' || p_scope_id, 0));
  INSERT INTO runtime.dev_setting AS s (user_id, scope, scope_id, key, value, updated_at)
  SELECT v_user, p_scope, p_scope_id, e.key, e.value, now() FROM jsonb_each(p_set) e
  ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE
    SET value = EXCLUDED.value, updated_at = now()
  WHERE s.user_id = v_user;
  DELETE FROM runtime.dev_setting s
  WHERE s.user_id = v_user AND s.scope = p_scope AND s.scope_id = p_scope_id
    AND s.key IN (SELECT jsonb_array_elements_text(p_clear));
  SELECT coalesce(jsonb_object_agg(s.key, s.value ORDER BY s.key), '{}'::jsonb),
    count(*) > 64 INTO v_values, v_over
  FROM runtime.dev_setting s
  WHERE s.user_id = v_user AND s.scope = p_scope AND s.scope_id = p_scope_id;
  IF v_over THEN RAISE EXCEPTION 'setting_cap' USING ERRCODE = 'P0001'; END IF;
  RETURN jsonb_build_object('scope', p_scope, 'scope_id', p_scope_id, 'values', v_values);
END $$;
ALTER FUNCTION runtime.dev_setting_put(text, text, jsonb, jsonb) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.dev_setting_put(text, text, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.dev_setting_put(text, text, jsonb, jsonb) TO platform_api_plans;

-- D. Whether the agent's dev setting requires the gate: the agent row, else the user row, else
-- false.
CREATE OR REPLACE FUNCTION runtime.agent_requires_gate(p_user text, p_agent public.ulid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT runtime.dev_setting_bool(p_user, p_agent, NULL, 'require_gate')
$$;
ALTER FUNCTION runtime.agent_requires_gate(text, public.ulid) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.agent_requires_gate(text, public.ulid) FROM PUBLIC;

-- E. plan_gate_finish -> {gate: {state, commit, clauses, check_files}, required, ready, mode,
-- force_with_lease, plan}, or {refused: 'plan_not_open'}: a running gate run gets the facts of its
-- commit. A plan no longer open is not a raise, so the run's failure is kept: the run fails and no
-- gate row is written. The plan is made ready_to_ship when the gate passed, or, for an agent that
-- does not require the gate, when the ship checks of plan_ship_gates pass; mode is then the ship
-- mode, else NULL. A required gate never asks plan_ship_gates: its clauses cover those checks.
-- The run passes when the plan was made ready, else fails.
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
    'force_with_lease', runtime.dev_setting_bool(v_plan.user_id, v_plan.agent_id, NULL,
      'force_with_lease'),
    'plan', runtime.plan_summary(v_plan.id));
END $$;
ALTER FUNCTION runtime.plan_gate_finish(public.ulid, jsonb) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_gate_finish(public.ulid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.plan_gate_finish(public.ulid, jsonb) TO runtime_service;
