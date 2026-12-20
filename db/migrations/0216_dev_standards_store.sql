CREATE OR REPLACE FUNCTION runtime.dev_standard_spec()
RETURNS TABLE (grp text, key text, kind text, stricter text, min_value integer,
  max_value integer, style boolean)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  VALUES
    ('coding'::text, 'max_file_lines'::text, 'number'::text, 'lower'::text, 50, 5000, false),
    ('coding', 'max_function_lines', 'number', 'lower', 5, 500, false),
    ('coding', 'max_nesting', 'number', 'lower', 1, 10, false),
    ('coding', 'naming', 'text', NULL, NULL, NULL, true),
    ('coding', 'comments', 'text', NULL, NULL, NULL, true),
    ('testing', 'tests_with_change', 'switch', 'on', NULL, NULL, false),
    ('testing', 'failing_test_first_for_bugfix', 'switch', 'on', NULL, NULL, false),
    ('testing', 'min_coverage_percent', 'number', 'higher', 0, 100, false),
    ('testing', 'test_naming', 'text', NULL, NULL, NULL, true),
    ('security', 'no_secrets_in_code', 'switch', 'on', NULL, NULL, false),
    ('security', 'validate_outside_input', 'switch', 'on', NULL, NULL, false),
    ('security', 'dependency_policy', 'text', NULL, NULL, NULL, false),
    ('version_control', 'commit_style', 'text', NULL, NULL, NULL, true),
    ('version_control', 'small_commits', 'switch', 'on', NULL, NULL, false),
    ('version_control', 'branch_naming', 'text', NULL, NULL, NULL, true),
    ('documentation', 'docs_with_change', 'switch', 'on', NULL, NULL, false),
    ('documentation', 'public_api_docs', 'switch', 'on', NULL, NULL, false),
    ('documentation', 'doc_style', 'text', NULL, NULL, NULL, true),
    ('performance', 'no_quadratic_on_unbounded_input', 'switch', 'on', NULL, NULL, false),
    ('performance', 'performance_notes', 'text', NULL, NULL, NULL, false),
    ('error_handling', 'no_silent_catch', 'switch', 'on', NULL, NULL, false),
    ('error_handling', 'error_style', 'text', NULL, NULL, NULL, true)
$$;

CREATE OR REPLACE FUNCTION runtime.dev_standards_valid(p_doc jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(p_doc) = 'object' THEN octet_length(p_doc::text) <= 16064
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_each(p_doc) g(grp, body)
      WHERE g.grp NOT IN (SELECT s.grp FROM runtime.dev_standard_spec() s)
        OR jsonb_typeof(g.body) <> 'object'
        OR EXISTS (
          SELECT 1
          FROM jsonb_each(CASE WHEN jsonb_typeof(g.body) = 'object' THEN g.body ELSE '{}' END)
            e(key, v)
          LEFT JOIN runtime.dev_standard_spec() s ON s.grp = g.grp AND s.key = e.key
          WHERE NOT coalesce(CASE
            WHEN e.key = 'notes' THEN jsonb_typeof(e.v) = 'string'
              AND char_length(e.v #>> '{}') BETWEEN 1 AND 1000
            WHEN s.kind = 'number' THEN runtime.dev_setting_whole(e.v, s.min_value, s.max_value)
            WHEN s.kind = 'switch' THEN jsonb_typeof(e.v) = 'boolean'
            WHEN s.kind = 'text' THEN jsonb_typeof(e.v) = 'string'
              AND char_length(e.v #>> '{}') BETWEEN 1 AND 300
          END, false)))
  ELSE false END
$$;

CREATE TABLE IF NOT EXISTS runtime.repo_standard (
  user_id text NOT NULL,
  repo_key text NOT NULL CHECK (char_length(repo_key) BETWEEN 1 AND 600),
  doc jsonb NOT NULL,
  doc_sha256 text NOT NULL CHECK (doc_sha256 ~ '^[0-9a-f]{64}$'),
  approved_sha256 text CHECK (approved_sha256 ~ '^[0-9a-f]{64}$'),
  approved_loosens jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(approved_loosens) = 'array'),
  rejected jsonb NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(rejected) = 'array' AND jsonb_array_length(rejected) <= 20),
  agent_id public.ulid,
  tainted boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, repo_key)
);

ALTER TABLE runtime.repo_standard OWNER TO runtime_owner;
ALTER TABLE runtime.repo_standard ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.repo_standard FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.repo_standard;
CREATE POLICY tenant_isolation ON runtime.repo_standard
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT ON runtime.repo_standard TO platform_api_plans;

CREATE OR REPLACE FUNCTION runtime.dev_standards_effect(p_base jsonb, p_repo_doc jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  WITH e AS (
    SELECT g.grp, k.key, k.v, p_base -> g.grp -> k.key AS b, s.kind, s.stricter, s.style
    FROM jsonb_each(CASE WHEN jsonb_typeof(p_repo_doc) = 'object' THEN p_repo_doc ELSE '{}' END)
      g(grp, body)
    CROSS JOIN LATERAL jsonb_each(
      CASE WHEN jsonb_typeof(g.body) = 'object' THEN g.body ELSE '{}' END) k(key, v)
    LEFT JOIN runtime.dev_standard_spec() s ON s.grp = g.grp AND s.key = k.key
  ), d AS (
    SELECT e.*, CASE
      WHEN e.kind = 'switch' THEN CASE WHEN e.v = 'true'::jsonb THEN 'apply' ELSE 'drop' END
      WHEN e.kind = 'number' THEN CASE
        WHEN jsonb_typeof(e.v) <> 'number' THEN 'pending'
        WHEN jsonb_typeof(e.b) IS DISTINCT FROM 'number' THEN 'apply'
        WHEN e.stricter = 'lower' AND e.v::numeric <= e.b::numeric THEN 'apply'
        WHEN e.stricter = 'higher' AND e.v::numeric >= e.b::numeric THEN 'apply'
        ELSE 'pending' END
      WHEN e.kind = 'text' AND e.style AND jsonb_typeof(e.v) = 'string'
        AND (e.b IS NULL OR e.b IN ('null'::jsonb, '""'::jsonb) OR e.b = e.v) THEN 'apply'
      ELSE 'pending' END AS effect
    FROM e
  )
  SELECT jsonb_build_object(
    'apply', coalesce(jsonb_agg(jsonb_build_object('group', d.grp, 'key', d.key, 'value', d.v)
      ORDER BY d.grp, d.key) FILTER (WHERE d.effect = 'apply'), '[]'),
    'pending', coalesce(jsonb_agg(jsonb_build_object('group', d.grp, 'key', d.key,
      'user_value', d.b, 'repo_value', d.v) ORDER BY d.grp, d.key)
      FILTER (WHERE d.effect = 'pending'), '[]'))
  FROM d
$$;

CREATE OR REPLACE FUNCTION runtime.dev_standards_base(p_user text, p_agent public.ulid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  WITH d AS MATERIALIZED (
    SELECT s.scope, s.value FROM runtime.dev_setting s
    WHERE s.user_id = p_user AND s.key = 'standards'
      AND (s.scope = 'user' OR (s.scope = 'agent' AND s.scope_id = p_agent))
      AND runtime.dev_standards_valid(s.value)
  ), k AS (
    SELECT DISTINCT ON (g.grp, e.key) g.grp, e.key, e.v, d.scope
    FROM d
    CROSS JOIN LATERAL jsonb_each(d.value) g(grp, body)
    CROSS JOIN LATERAL jsonb_each(
      CASE WHEN jsonb_typeof(g.body) = 'object' THEN g.body ELSE '{}' END) e(key, v)
    ORDER BY g.grp, e.key, d.scope = 'agent' DESC
  )
  SELECT coalesce(jsonb_object_agg(x.grp, x.keys), '{}') FROM (
    SELECT k.grp, jsonb_object_agg(k.key, jsonb_build_object('value', k.v, 'source', k.scope))
      AS keys
    FROM k GROUP BY k.grp) x
$$;

CREATE OR REPLACE FUNCTION runtime.dev_standards_values(p_map jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT coalesce(jsonb_object_agg(g.grp, (SELECT coalesce(jsonb_object_agg(k.key, k.v -> 'value'),
      '{}') FROM jsonb_each(g.body) k(key, v))), '{}')
  FROM jsonb_each(p_map) g(grp, body)
$$;

CREATE OR REPLACE FUNCTION runtime.dev_standards_lay(p_map jsonb, p_entries jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  e jsonb;
BEGIN
  FOR e IN SELECT x FROM jsonb_array_elements(p_entries) a(x) WHERE x ->> 'key' <> 'notes' LOOP
    p_map := jsonb_set(p_map, ARRAY[e ->> 'group'], coalesce(p_map -> (e ->> 'group'), '{}')
      || jsonb_build_object(e ->> 'key', jsonb_build_object(
        'value', coalesce(e -> 'value', e -> 'repo_value'), 'source', 'repo')));
  END LOOP;
  RETURN p_map;
END $$;

CREATE OR REPLACE FUNCTION runtime.dev_standards_notes(p_base jsonb, p_pending jsonb,
  p_ok boolean)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT coalesce(jsonb_object_agg(a.grp, a.list), '{}') FROM (
    SELECT u.grp, jsonb_agg(u.note ORDER BY u.o) AS list FROM (
      SELECT g.grp, 0 AS o, jsonb_build_object('text', g.body -> 'notes' -> 'value',
        'source', g.body -> 'notes' -> 'source') AS note
      FROM jsonb_each(p_base) g(grp, body) WHERE g.body ? 'notes'
      UNION ALL
      SELECT x ->> 'group', 1, jsonb_build_object('text', x -> 'repo_value', 'source', 'repo')
      FROM jsonb_array_elements(p_pending) p(x) WHERE p_ok AND x ->> 'key' = 'notes'
    ) u GROUP BY u.grp) a
$$;

CREATE OR REPLACE FUNCTION runtime.dev_standards_repo_ok(p_row runtime.repo_standard,
  p_pending jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT coalesce(jsonb_array_length(p_pending), 0) = 0 OR coalesce(
    p_row.approved_sha256 = p_row.doc_sha256 AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_pending) p(x)
      WHERE NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_row.approved_loosens) a(y)
        WHERE y -> 'group' = x -> 'group' AND y -> 'key' = x -> 'key'
          AND y -> 'repo_value' = x -> 'repo_value')), false)
$$;

CREATE OR REPLACE FUNCTION runtime.dev_standards_merged(p_user text, p_agent public.ulid,
  p_repo_key text)
RETURNS jsonb LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_base jsonb := runtime.dev_standards_base(p_user, p_agent);
  r runtime.repo_standard;
  v_eff jsonb;
  v_ok boolean;
  v_map jsonb;
BEGIN
  IF p_repo_key IS NOT NULL THEN
    SELECT * INTO r FROM runtime.repo_standard s
    WHERE s.user_id = p_user AND s.repo_key = p_repo_key;
  END IF;
  v_eff := runtime.dev_standards_effect(runtime.dev_standards_values(v_base), r.doc);
  v_ok := runtime.dev_standards_repo_ok(r, v_eff -> 'pending');
  v_map := runtime.dev_standards_lay(v_base, v_eff -> 'apply');
  IF v_ok THEN v_map := runtime.dev_standards_lay(v_map, v_eff -> 'pending'); END IF;
  RETURN jsonb_build_object(
    'groups', (SELECT coalesce(jsonb_object_agg(g.grp, g.body - 'notes'), '{}')
      FROM jsonb_each(v_map) g(grp, body) WHERE g.body - 'notes' <> '{}'::jsonb),
    'notes', runtime.dev_standards_notes(v_base, v_eff -> 'pending', v_ok),
    'rules', jsonb_strip_nulls(jsonb_build_object(
      'maxFileLines', v_map #> '{coding,max_file_lines,value}',
      'maxFunctionLines', v_map #> '{coding,max_function_lines,value}',
      'maxNesting', v_map #> '{coding,max_nesting,value}')),
    'repo', CASE WHEN r.user_id IS NOT NULL THEN jsonb_build_object('sha256', r.doc_sha256,
      'state', CASE WHEN r.rejected ? r.doc_sha256 THEN 'rejected'
        WHEN jsonb_array_length(v_eff -> 'pending') > 0 AND NOT v_ok THEN 'pending'
        ELSE 'applied' END,
      'loosens', v_eff -> 'pending', 'updated_at', r.updated_at) END);
END $$;

CREATE OR REPLACE FUNCTION runtime.repo_standard_put(p_user text, p_agent public.ulid,
  p_repo_key text, p_doc jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_repo jsonb;
BEGIN
  IF NOT coalesce(runtime.dev_standards_valid(p_doc), false) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'plan_invalid';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_each(p_doc) g(grp, body) WHERE g.body <> '{}'::jsonb) THEN
    DELETE FROM runtime.repo_standard WHERE user_id = p_user AND repo_key = p_repo_key;
    RETURN NULL;
  END IF;
  INSERT INTO runtime.repo_standard AS s (user_id, repo_key, doc, doc_sha256, agent_id, tainted,
    updated_at)
  VALUES (p_user, p_repo_key, p_doc, encode(sha256(convert_to(p_doc::text, 'UTF8')), 'hex'),
    p_agent, true, now())
  ON CONFLICT (user_id, repo_key) DO UPDATE
    SET doc = EXCLUDED.doc, doc_sha256 = EXCLUDED.doc_sha256, agent_id = EXCLUDED.agent_id,
      tainted = true, updated_at = now()
  WHERE s.user_id = p_user;
  v_repo := runtime.dev_standards_merged(p_user, p_agent, p_repo_key) -> 'repo';
  RETURN jsonb_build_object('sha256', v_repo -> 'sha256', 'state', v_repo -> 'state',
    'loosens', jsonb_array_length(v_repo -> 'loosens'));
END $$;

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
  DELETE FROM runtime.repo_standard WHERE user_id = OLD.id;
  DELETE FROM runtime.dev_setting WHERE user_id = OLD.id;
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['dev_standard_spec()', 'dev_standards_valid(jsonb)',
    'dev_standards_effect(jsonb,jsonb)', 'dev_standards_base(text,public.ulid)',
    'dev_standards_values(jsonb)', 'dev_standards_lay(jsonb,jsonb)',
    'dev_standards_notes(jsonb,jsonb,boolean)',
    'dev_standards_repo_ok(runtime.repo_standard,jsonb)',
    'dev_standards_merged(text,public.ulid,text)',
    'repo_standard_put(text,public.ulid,text,jsonb)', 'purge_user_dev_settings()']
  LOOP
    EXECUTE format('ALTER FUNCTION runtime.%s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION runtime.%s FROM PUBLIC', f);
  END LOOP;
END $$;
