-- Owning component: operational-store (drops the three settings tables of 0192, 0198 and 0203
-- with the one-release mirror of 0207; idempotent).
-- runtime.dev_setting (0207) holds every development setting: 0208 copied the rows of
-- runtime.dev_agent_setting, runtime.repo_setting and runtime.dev_user_setting into it, and set
-- E-b (0211, 0212) replaced the last SQL reader of those tables. No row is copied here: the store
-- is the truth, and a copy could overwrite a value the user changed in it.
-- A. Locks: runtime.dev_setting first, then runtime.dev_agent_setting, runtime.dev_user_setting
--    and runtime.repo_setting, each ACCESS EXCLUSIVE until the end of the transaction. A running
--    write that holds an old table and then reaches the store (the mirror trigger of an older
--    release) can cross with these locks: the lock timeout or a deadlock error then stops the
--    migration with nothing changed. FORCE ROW LEVEL SECURITY is
--    lifted on each old table only to count its rows (the migrator has no app.user_id); the table
--    is dropped in this same transaction. A NOTICE gives the counts.
-- B. runtime.repo_setting_set, runtime.dev_agent_setting_set and runtime.dev_user_setting_set
--    replaced: same signatures, refusals, store writes, owner and grants (platform_api_plans
--    only). Each answers the keys it answered before, built from the scope's own store rows after
--    the write: a key without a row (or with a value that does not fit it) reads the old column
--    default (no_checks false, require_gate false, force_with_lease false, follow_up true,
--    follow_up_days 7); updated_at is the newest updated_at of those rows, else now().
-- C. runtime.purge_user_dev_settings replaced: the body of 0216 without the three old tables.
-- D. The trigger dev_setting_mirror_out on runtime.dev_setting, the three tables (with their
--    triggers, policies and grants) and the six mirror functions are dropped, in that order.
-- runtime.dev_setting, its rows, policies and grants, runtime.dev_setting_put and the readers
-- stay as they are. SECURITY DEFINER functions are owned by runtime_owner, closed to PUBLIC and
-- granted to exactly the role named. Every function is SET search_path = pg_catalog, runtime,
-- public, pg_temp (pg_temp last) and names every table, type and function schema-qualified. The
-- user is never an argument of a SECURITY DEFINER function: it is app.user_id.
-- Deploy: the first statement sets lock_timeout to 5s. On a lock timeout or a deadlock error
-- nothing has changed; run the migration again.
SET LOCAL lock_timeout = '5s';

-- A. Locks and counts.
LOCK TABLE runtime.dev_setting IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  v_agent bigint := 0;
  v_repo bigint := 0;
  v_user bigint := 0;
BEGIN
  IF to_regclass('runtime.dev_agent_setting') IS NOT NULL THEN
    LOCK TABLE runtime.dev_agent_setting IN ACCESS EXCLUSIVE MODE;
  END IF;
  IF to_regclass('runtime.dev_user_setting') IS NOT NULL THEN
    LOCK TABLE runtime.dev_user_setting IN ACCESS EXCLUSIVE MODE;
  END IF;
  IF to_regclass('runtime.repo_setting') IS NOT NULL THEN
    LOCK TABLE runtime.repo_setting IN ACCESS EXCLUSIVE MODE;
  END IF;
  IF to_regclass('runtime.dev_agent_setting') IS NOT NULL THEN
    ALTER TABLE runtime.dev_agent_setting NO FORCE ROW LEVEL SECURITY;
    SELECT count(*) INTO v_agent FROM runtime.dev_agent_setting;
  END IF;
  IF to_regclass('runtime.repo_setting') IS NOT NULL THEN
    ALTER TABLE runtime.repo_setting NO FORCE ROW LEVEL SECURITY;
    SELECT count(*) INTO v_repo FROM runtime.repo_setting;
  END IF;
  IF to_regclass('runtime.dev_user_setting') IS NOT NULL THEN
    ALTER TABLE runtime.dev_user_setting NO FORCE ROW LEVEL SECURITY;
    SELECT count(*) INTO v_user FROM runtime.dev_user_setting;
  END IF;
  RAISE NOTICE '0218: dropping runtime.dev_agent_setting (% rows), runtime.repo_setting (% rows), runtime.dev_user_setting (% rows); their values live in runtime.dev_setting since 0208',
    v_agent, v_repo, v_user;
END $$;

-- B1. repo_setting_set -> {user_id, repo_key, no_checks, updated_at}.
CREATE OR REPLACE FUNCTION runtime.repo_setting_set(p_repo_key text, p_no_checks boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := runtime.repo_check_lock(p_repo_key);
BEGIN
  IF p_no_checks IS NULL THEN RAISE EXCEPTION 'check_invalid' USING ERRCODE = 'P0001'; END IF;
  INSERT INTO runtime.dev_setting AS s (user_id, scope, scope_id, key, value, updated_at)
  VALUES (v_user, 'repo', p_repo_key, 'no_checks', to_jsonb(p_no_checks), now())
  ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE
    SET value = EXCLUDED.value, updated_at = now()
  WHERE s.user_id = v_user;
  RETURN (SELECT jsonb_build_object('user_id', v_user, 'repo_key', p_repo_key,
      'no_checks', coalesce(bool_or(s.value = 'true'::jsonb), false),
      'updated_at', coalesce(max(s.updated_at), now()))
    FROM runtime.dev_setting s
    WHERE s.user_id = v_user AND s.scope = 'repo' AND s.scope_id = p_repo_key
      AND s.key = 'no_checks' AND runtime.dev_setting_valid(s.key, s.value));
END $$;
ALTER FUNCTION runtime.repo_setting_set(text, boolean) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.repo_setting_set(text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.repo_setting_set(text, boolean) TO platform_api_plans;

-- B2. dev_agent_setting_set -> {user_id, agent_id, require_gate, force_with_lease, updated_at}.
-- NULL leaves a field as it is; a field with no agent row answers false (the user row, else the
-- default, still applies to the readers).
CREATE OR REPLACE FUNCTION runtime.dev_agent_setting_set(
  p_agent_id public.ulid, p_require_gate boolean, p_force_with_lease boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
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
  RETURN (SELECT jsonb_build_object('user_id', v_user, 'agent_id', p_agent_id,
      'require_gate', coalesce(bool_or(s.value = 'true'::jsonb)
        FILTER (WHERE s.key = 'require_gate'), false),
      'force_with_lease', coalesce(bool_or(s.value = 'true'::jsonb)
        FILTER (WHERE s.key = 'force_with_lease'), false),
      'updated_at', coalesce(max(s.updated_at), now()))
    FROM runtime.dev_setting s
    WHERE s.user_id = v_user AND s.scope = 'agent' AND s.scope_id = p_agent_id
      AND s.key IN ('require_gate', 'force_with_lease')
      AND runtime.dev_setting_valid(s.key, s.value));
END $$;
ALTER FUNCTION runtime.dev_agent_setting_set(public.ulid, boolean, boolean) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.dev_agent_setting_set(public.ulid, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.dev_agent_setting_set(public.ulid, boolean, boolean)
  TO platform_api_plans;

-- B3. dev_user_setting_set -> {user_id, follow_up, follow_up_days, updated_at}. NULL leaves a
-- field as it is (on and 7 days with no row); days outside 1..30: 'plan_invalid'.
CREATE OR REPLACE FUNCTION runtime.dev_user_setting_set(p_follow_up boolean, p_follow_up_days integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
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
  RETURN (SELECT jsonb_build_object('user_id', v_user,
      'follow_up', coalesce(bool_or(s.value = 'true'::jsonb)
        FILTER (WHERE s.key = 'follow_up'), true),
      'follow_up_days', coalesce(max(CASE WHEN s.key = 'follow_up_days'
        THEN s.value::numeric::integer END), 7),
      'updated_at', coalesce(max(s.updated_at), now()))
    FROM runtime.dev_setting s
    WHERE s.user_id = v_user AND s.scope = 'user' AND s.scope_id = ''
      AND s.key IN ('follow_up', 'follow_up_days')
      AND runtime.dev_setting_valid(s.key, s.value));
END $$;
ALTER FUNCTION runtime.dev_user_setting_set(boolean, integer) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.dev_user_setting_set(boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.dev_user_setting_set(boolean, integer) TO platform_api_plans;

-- C. User delete: the body of 0216 without the three old tables.
CREATE OR REPLACE FUNCTION runtime.purge_user_dev_settings()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_previous text := current_setting('app.user_id', true);
BEGIN
  PERFORM set_config('app.user_id', OLD.id::text, true);
  DELETE FROM runtime.plan WHERE user_id = OLD.id;
  DELETE FROM runtime.sub_agent WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_map WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check_proposal WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_standard WHERE user_id = OLD.id;
  DELETE FROM runtime.dev_setting WHERE user_id = OLD.id;
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;
ALTER FUNCTION runtime.purge_user_dev_settings() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_user_dev_settings() FROM PUBLIC;

-- D. The mirror trigger, the three tables, then the six mirror functions.
DROP TRIGGER IF EXISTS dev_setting_mirror_out ON runtime.dev_setting;

DROP TABLE IF EXISTS runtime.dev_agent_setting;
DROP TABLE IF EXISTS runtime.repo_setting;
DROP TABLE IF EXISTS runtime.dev_user_setting;

DROP FUNCTION IF EXISTS runtime.dev_setting_mirror_out();
DROP FUNCTION IF EXISTS runtime.dev_agent_setting_mirror_in();
DROP FUNCTION IF EXISTS runtime.repo_setting_mirror_in();
DROP FUNCTION IF EXISTS runtime.dev_user_setting_mirror_in();
DROP FUNCTION IF EXISTS runtime.dev_setting_mirror_row(runtime.dev_setting, boolean);
DROP FUNCTION IF EXISTS runtime.dev_setting_mirror_put(text, text, text, text, jsonb);
