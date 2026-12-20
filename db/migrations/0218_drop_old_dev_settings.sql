SET LOCAL lock_timeout = '5s';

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
