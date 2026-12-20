SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS runtime.dev_setting (
  user_id text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('user', 'agent', 'repo')),
  scope_id text NOT NULL DEFAULT '' CHECK (char_length(scope_id) <= 600),
  key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{1,40}$'),
  value jsonb NOT NULL CHECK (pg_column_size(value) <= 20000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, scope, scope_id, key),
  CONSTRAINT dev_setting_user_scope_id CHECK ((scope = 'user') = (scope_id = ''))
);

ALTER TABLE runtime.dev_setting OWNER TO runtime_owner;
ALTER TABLE runtime.dev_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.dev_setting FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.dev_setting;
CREATE POLICY tenant_isolation ON runtime.dev_setting
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT ON runtime.dev_setting TO runtime_service, platform_api_plans;

CREATE OR REPLACE FUNCTION runtime.dev_setting_keys() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT ARRAY['require_gate', 'force_with_lease', 'no_checks', 'follow_up', 'follow_up_days',
    'follow_up_minutes', 'plan_approval', 'plan_approval_tasks', 'review_mode', 'verify_attempts',
    'gate_clauses_off', 'wave_width', 'rerun_failed', 'job_minutes_max', 'registry_hosts',
    'check_budget', 'check_budget_percent', 'affected_tests', 'test_first', 'question_style',
    'map_in_repo']
$$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_default(p_key text) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE p_key
    WHEN 'require_gate' THEN 'false' WHEN 'force_with_lease' THEN 'false'
    WHEN 'no_checks' THEN 'false' WHEN 'follow_up' THEN 'true'
    WHEN 'follow_up_days' THEN '7' WHEN 'follow_up_minutes' THEN '30'
    WHEN 'plan_approval' THEN '"risky"' WHEN 'plan_approval_tasks' THEN '0'
    WHEN 'review_mode' THEN '"before_ship"' WHEN 'verify_attempts' THEN '3'
    WHEN 'gate_clauses_off' THEN '[]' WHEN 'wave_width' THEN 'null'
    WHEN 'rerun_failed' THEN 'true' WHEN 'job_minutes_max' THEN '120'
    WHEN 'registry_hosts' THEN '[]' WHEN 'check_budget' THEN '"warn"'
    WHEN 'check_budget_percent' THEN '50' WHEN 'affected_tests' THEN 'true'
    WHEN 'test_first' THEN 'false' WHEN 'question_style' THEN '"ask"'
    WHEN 'map_in_repo' THEN 'false'
  END::jsonb
$$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_user_only(p_key text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT p_key IN ('follow_up', 'follow_up_days', 'follow_up_minutes', 'registry_hosts')
$$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_whole(v jsonb, lo integer, hi integer)
RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(v) = 'number'
    THEN v::numeric = trunc(v::numeric) AND v::numeric BETWEEN lo AND hi ELSE false END
$$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_valid(p_key text, v jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT coalesce(CASE
    WHEN p_key IN ('require_gate', 'force_with_lease', 'no_checks', 'follow_up', 'rerun_failed',
      'affected_tests', 'test_first', 'map_in_repo') THEN jsonb_typeof(v) = 'boolean'
    WHEN p_key = 'follow_up_days' THEN runtime.dev_setting_whole(v, 1, 30)
    WHEN p_key = 'follow_up_minutes' THEN v IN ('15'::jsonb, '30'::jsonb, '60'::jsonb)
    WHEN p_key = 'plan_approval' THEN v IN ('"always"'::jsonb, '"risky"', '"never"')
    WHEN p_key = 'plan_approval_tasks' THEN runtime.dev_setting_whole(v, 0, 40)
    WHEN p_key = 'review_mode' THEN v IN ('"before_ship"'::jsonb, '"per_wave"', '"off"')
    WHEN p_key = 'verify_attempts' THEN runtime.dev_setting_whole(v, 1, 10)
    WHEN p_key = 'wave_width' THEN v = 'null'::jsonb OR runtime.dev_setting_whole(v, 1, 16)
    WHEN p_key = 'job_minutes_max' THEN runtime.dev_setting_whole(v, 1, 120)
    WHEN p_key = 'check_budget' THEN v IN ('"off"'::jsonb, '"warn"', '"fail"')
    WHEN p_key = 'check_budget_percent' THEN runtime.dev_setting_whole(v, 10, 500)
    WHEN p_key = 'question_style' THEN v IN ('"ask"'::jsonb, '"assume_and_note"')
    WHEN p_key IN ('gate_clauses_off', 'registry_hosts') THEN jsonb_typeof(v) = 'array'
      AND jsonb_array_length(v) <= CASE p_key WHEN 'gate_clauses_off' THEN 4 ELSE 20 END
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v) e(x)
        WHERE jsonb_typeof(x) <> 'string' OR CASE p_key
          WHEN 'gate_clauses_off' THEN x #>> '{}' NOT IN ('checks', 'findings', 'base', 'check_files')
          ELSE char_length(x #>> '{}') > 253 OR x #>> '{}' = 'localhost' OR x #>> '{}' !~
            '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{1,63}$' END)
      AND (SELECT count(DISTINCT x) = count(*) FROM jsonb_array_elements(v) e(x))
  END, false)
$$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_row(
  p_user text, p_agent public.ulid, p_repo_key text, p_key text)
RETURNS TABLE (value jsonb, source text) LANGUAGE sql STABLE
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT s.value, s.scope FROM runtime.dev_setting s
  WHERE s.user_id = p_user AND s.key = p_key AND CASE
    WHEN p_key = 'no_checks' THEN s.scope = 'repo' AND s.scope_id = p_repo_key
    WHEN runtime.dev_setting_user_only(p_key) THEN s.scope = 'user'
    ELSE s.scope = 'user' OR (s.scope = 'agent' AND s.scope_id = p_agent) END
    AND runtime.dev_setting_valid(p_key, s.value)
  ORDER BY s.scope = 'agent' DESC LIMIT 1
$$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_raw(
  p_user text, p_agent public.ulid, p_repo_key text, p_key text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT r.value FROM runtime.dev_setting_row(p_user, p_agent, p_repo_key, p_key) r
$$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_bool(
  p_user text, p_agent public.ulid, p_repo_key text, p_key text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(r) = 'boolean' THEN r::boolean
    WHEN jsonb_typeof(d) = 'boolean' THEN d::boolean END
  FROM (SELECT runtime.dev_setting_raw(p_user, p_agent, p_repo_key, p_key) AS r,
    runtime.dev_setting_default(p_key) AS d) x
$$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_int(
  p_user text, p_agent public.ulid, p_repo_key text, p_key text, p_min integer, p_max integer)
RETURNS integer LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN runtime.dev_setting_whole(r, p_min, p_max) THEN r::numeric::integer
    WHEN jsonb_typeof(d) = 'number' THEN d::numeric::integer END
  FROM (SELECT runtime.dev_setting_raw(p_user, p_agent, p_repo_key, p_key) AS r,
    runtime.dev_setting_default(p_key) AS d) x
$$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_text(
  p_user text, p_agent public.ulid, p_repo_key text, p_key text, p_allowed text[])
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(r) = 'string' AND r #>> '{}' = ANY (p_allowed) THEN r #>> '{}'
    ELSE runtime.dev_setting_default(p_key) #>> '{}' END
  FROM (SELECT runtime.dev_setting_raw(p_user, p_agent, p_repo_key, p_key) AS r) x
$$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_json(
  p_user text, p_agent public.ulid, p_repo_key text, p_key text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT coalesce(runtime.dev_setting_raw(p_user, p_agent, p_repo_key, p_key),
    runtime.dev_setting_default(p_key))
$$;

CREATE OR REPLACE FUNCTION runtime.dev_settings_for(p_agent_id public.ulid, p_repo_key text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
BEGIN
  IF coalesce(v_user, '') = '' THEN RETURN '{}'::jsonb; END IF;
  RETURN (SELECT jsonb_object_agg(k.key, CASE WHEN runtime.dev_setting_valid(k.key, r.value)
      THEN jsonb_build_object('value', r.value, 'source', r.source)
      ELSE jsonb_build_object('value', runtime.dev_setting_default(k.key), 'source', 'default')
    END)
    FROM unnest(runtime.dev_setting_keys()) k(key)
    LEFT JOIN LATERAL runtime.dev_setting_row(v_user, p_agent_id, p_repo_key, k.key) r ON true);
END $$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_mirror_row(r runtime.dev_setting, p_gone boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_on boolean := NOT p_gone AND r.value = 'true'::jsonb;
BEGIN
  IF r.key IN ('require_gate', 'force_with_lease') AND r.scope = 'agent' THEN
    INSERT INTO runtime.dev_agent_setting AS s (user_id, agent_id, require_gate, force_with_lease,
      updated_at)
    VALUES (r.user_id, r.scope_id, r.key = 'require_gate' AND v_on,
      r.key = 'force_with_lease' AND v_on, now())
    ON CONFLICT (user_id, agent_id) DO UPDATE
      SET require_gate = CASE WHEN r.key = 'require_gate' THEN v_on ELSE s.require_gate END,
        force_with_lease = CASE WHEN r.key = 'force_with_lease' THEN v_on
          ELSE s.force_with_lease END,
        updated_at = now()
    WHERE s.user_id = r.user_id;
  ELSIF r.key = 'no_checks' AND r.scope = 'repo' THEN
    INSERT INTO runtime.repo_setting AS s (user_id, repo_key, no_checks, updated_at)
    VALUES (r.user_id, r.scope_id, v_on, now())
    ON CONFLICT (user_id, repo_key) DO UPDATE SET no_checks = v_on, updated_at = now()
    WHERE s.user_id = r.user_id;
  ELSIF r.key = 'follow_up' AND r.scope = 'user' THEN
    INSERT INTO runtime.dev_user_setting AS s (user_id, follow_up, updated_at)
    VALUES (r.user_id, p_gone OR r.value IS DISTINCT FROM 'false'::jsonb, now())
    ON CONFLICT (user_id) DO UPDATE SET follow_up = EXCLUDED.follow_up, updated_at = now()
    WHERE s.user_id = r.user_id;
  ELSIF r.key = 'follow_up_days' AND r.scope = 'user' THEN
    INSERT INTO runtime.dev_user_setting AS s (user_id, follow_up_days, updated_at)
    VALUES (r.user_id, CASE WHEN NOT p_gone AND runtime.dev_setting_whole(r.value, 1, 30)
      THEN r.value::numeric::integer ELSE 7 END, now())
    ON CONFLICT (user_id) DO UPDATE SET follow_up_days = EXCLUDED.follow_up_days,
      updated_at = now()
    WHERE s.user_id = r.user_id;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_mirror_put(
  p_user text, p_scope text, p_scope_id text, p_key text, p_value jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
BEGIN
  IF p_value IS NULL THEN
    DELETE FROM runtime.dev_setting
    WHERE user_id = p_user AND scope = p_scope AND scope_id = p_scope_id AND key = p_key;
  ELSE
    INSERT INTO runtime.dev_setting AS s (user_id, scope, scope_id, key, value, updated_at)
    VALUES (p_user, p_scope, p_scope_id, p_key, p_value, now())
    ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE
      SET value = EXCLUDED.value, updated_at = now()
    WHERE s.user_id = p_user;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION runtime.dev_setting_mirror_out()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
BEGIN
  IF pg_trigger_depth() > 1 OR coalesce(v_user, '') = '' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (OLD.user_id, OLD.scope, OLD.scope_id, OLD.key)
      IS DISTINCT FROM (NEW.user_id, NEW.scope, NEW.scope_id, NEW.key)) THEN
    IF OLD.user_id = v_user THEN PERFORM runtime.dev_setting_mirror_row(OLD, true); END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.user_id = v_user THEN
    PERFORM runtime.dev_setting_mirror_row(NEW, false);
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION runtime.dev_agent_setting_mirror_in()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_moved boolean := TG_OP = 'UPDATE'
    AND (OLD.user_id, OLD.agent_id) IS DISTINCT FROM (NEW.user_id, NEW.agent_id);
BEGIN
  IF pg_trigger_depth() > 1 OR coalesce(v_user, '') = '' THEN RETURN NULL; END IF;
  IF (TG_OP = 'DELETE' OR v_moved) AND OLD.user_id = v_user THEN
    PERFORM runtime.dev_setting_mirror_put(v_user, 'agent', OLD.agent_id, k, NULL)
    FROM unnest(ARRAY['require_gate', 'force_with_lease']) k;
  END IF;
  IF TG_OP = 'DELETE' OR NEW.user_id <> v_user THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' OR v_moved THEN
    IF NEW.require_gate THEN
      PERFORM runtime.dev_setting_mirror_put(v_user, 'agent', NEW.agent_id, 'require_gate', 'true');
    END IF;
    IF NEW.force_with_lease THEN
      PERFORM runtime.dev_setting_mirror_put(v_user, 'agent', NEW.agent_id, 'force_with_lease',
        'true');
    END IF;
    RETURN NULL;
  END IF;
  IF OLD.require_gate IS DISTINCT FROM NEW.require_gate THEN
    PERFORM runtime.dev_setting_mirror_put(v_user, 'agent', NEW.agent_id, 'require_gate',
      to_jsonb(NEW.require_gate));
  END IF;
  IF OLD.force_with_lease IS DISTINCT FROM NEW.force_with_lease THEN
    PERFORM runtime.dev_setting_mirror_put(v_user, 'agent', NEW.agent_id, 'force_with_lease',
      to_jsonb(NEW.force_with_lease));
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION runtime.repo_setting_mirror_in()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
BEGIN
  IF pg_trigger_depth() > 1 OR coalesce(v_user, '') = '' THEN RETURN NULL; END IF;
  IF (TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (OLD.user_id, OLD.repo_key) IS DISTINCT FROM
      (NEW.user_id, NEW.repo_key))) AND OLD.user_id = v_user THEN
    PERFORM runtime.dev_setting_mirror_put(v_user, 'repo', OLD.repo_key, 'no_checks', NULL);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.user_id = v_user THEN
    PERFORM runtime.dev_setting_mirror_put(v_user, 'repo', NEW.repo_key, 'no_checks',
      to_jsonb(NEW.no_checks));
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION runtime.dev_user_setting_mirror_in()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
BEGIN
  IF pg_trigger_depth() > 1 OR coalesce(v_user, '') = '' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' AND OLD.user_id = v_user THEN
    PERFORM runtime.dev_setting_mirror_put(v_user, 'user', '', k, NULL)
    FROM unnest(ARRAY['follow_up', 'follow_up_days']) k;
  ELSIF TG_OP <> 'DELETE' AND NEW.user_id = v_user THEN
    PERFORM runtime.dev_setting_mirror_put(v_user, 'user', '', 'follow_up',
      to_jsonb(NEW.follow_up));
    PERFORM runtime.dev_setting_mirror_put(v_user, 'user', '', 'follow_up_days',
      to_jsonb(NEW.follow_up_days));
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS dev_setting_mirror_out ON runtime.dev_setting;
CREATE TRIGGER dev_setting_mirror_out AFTER INSERT OR UPDATE OR DELETE ON runtime.dev_setting
  FOR EACH ROW EXECUTE FUNCTION runtime.dev_setting_mirror_out();
DROP TRIGGER IF EXISTS dev_setting_mirror_in ON runtime.dev_agent_setting;
CREATE TRIGGER dev_setting_mirror_in AFTER INSERT OR UPDATE OR DELETE ON runtime.dev_agent_setting
  FOR EACH ROW EXECUTE FUNCTION runtime.dev_agent_setting_mirror_in();
DROP TRIGGER IF EXISTS dev_setting_mirror_in ON runtime.repo_setting;
CREATE TRIGGER dev_setting_mirror_in AFTER INSERT OR UPDATE OR DELETE ON runtime.repo_setting
  FOR EACH ROW EXECUTE FUNCTION runtime.repo_setting_mirror_in();
DROP TRIGGER IF EXISTS dev_setting_mirror_in ON runtime.dev_user_setting;
CREATE TRIGGER dev_setting_mirror_in AFTER INSERT OR UPDATE OR DELETE ON runtime.dev_user_setting
  FOR EACH ROW EXECUTE FUNCTION runtime.dev_user_setting_mirror_in();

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
  DELETE FROM runtime.repo_setting WHERE user_id = OLD.id;
  DELETE FROM runtime.dev_agent_setting WHERE user_id = OLD.id;
  DELETE FROM runtime.dev_user_setting WHERE user_id = OLD.id;
  DELETE FROM runtime.dev_setting WHERE user_id = OLD.id;
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['dev_setting_keys()', 'dev_setting_default(text)',
    'dev_setting_user_only(text)', 'dev_setting_whole(jsonb,integer,integer)',
    'dev_setting_valid(text,jsonb)', 'dev_setting_row(text,public.ulid,text,text)',
    'dev_setting_raw(text,public.ulid,text,text)', 'dev_setting_bool(text,public.ulid,text,text)',
    'dev_setting_int(text,public.ulid,text,text,integer,integer)',
    'dev_setting_text(text,public.ulid,text,text,text[])',
    'dev_setting_json(text,public.ulid,text,text)', 'dev_settings_for(public.ulid,text)',
    'dev_setting_mirror_row(runtime.dev_setting,boolean)',
    'dev_setting_mirror_put(text,text,text,text,jsonb)', 'dev_setting_mirror_out()',
    'dev_agent_setting_mirror_in()', 'repo_setting_mirror_in()', 'dev_user_setting_mirror_in()',
    'purge_user_dev_settings()']
  LOOP
    EXECUTE format('ALTER FUNCTION runtime.%s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION runtime.%s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.dev_settings_for(public.ulid, text)
  TO runtime_service, platform_api_plans;
