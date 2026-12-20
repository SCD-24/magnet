GRANT SELECT ON runtime.repo_check, runtime.repo_check_proposal, runtime.repo_setting,
  runtime.verify_run, runtime.verify_result, runtime.verify_test TO platform_api_plans;

CREATE OR REPLACE FUNCTION runtime.repo_check_lock(p_repo_key text) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE v_user text := current_setting('app.user_id', true);
BEGIN
  IF coalesce(v_user, '') = '' THEN
    RAISE EXCEPTION 'plan_not_found' USING ERRCODE = 'P0001';
  END IF;
  IF coalesce(char_length(p_repo_key) NOT BETWEEN 1 AND 600, true) THEN
    RAISE EXCEPTION 'check_invalid' USING ERRCODE = 'P0001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('repo_checks:' || v_user || ':' || p_repo_key, 0));
  RETURN v_user;
END $$;

CREATE OR REPLACE FUNCTION runtime.repo_check_paths_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT coalesce(jsonb_typeof(p) = 'array' AND jsonb_array_length(p) <= 32
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p) e
      WHERE jsonb_typeof(e) <> 'string' OR char_length(e #>> '{}') > 300), false)
$$;

CREATE OR REPLACE FUNCTION runtime.repo_check_cap(
  p_user text, p_repo_key text, p_id text, p_tier text, p_timeout_s integer)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  timeout_sum_max constant integer := 6000;
  v_setup integer;
  v_other integer;
  v_sum integer;
BEGIN
  SELECT count(*) FILTER (WHERE k.tier = 'setup'), count(*) FILTER (WHERE k.tier <> 'setup'),
    coalesce(sum(k.timeout_s), 0)
  INTO v_setup, v_other, v_sum
  FROM runtime.repo_check k
  WHERE k.user_id = p_user AND k.repo_key = p_repo_key AND k.id <> p_id;
  IF (p_tier = 'setup' AND v_setup >= 1) OR (p_tier <> 'setup' AND v_other >= 15)
     OR v_sum + p_timeout_s > timeout_sum_max THEN
    RAISE EXCEPTION 'check_cap' USING ERRCODE = 'P0001';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION runtime.repo_check_approve(p runtime.repo_check_proposal)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
BEGIN
  IF encode(sha256(convert_to(p.script_text, 'UTF8')), 'hex') <> p.script_sha256
     OR runtime.repo_check_hash(p.tier, p.command, p.script_sha256, p.affected_command,
          p.report_path, p.timeout_s) <> p.approval_hash THEN
    RAISE EXCEPTION 'check_invalid' USING ERRCODE = 'P0001';
  END IF;
  PERFORM runtime.repo_check_cap(p.user_id, p.repo_key, p.check_id, p.tier, p.timeout_s);
  INSERT INTO runtime.repo_check AS k (user_id, repo_key, id, tier, command, script_text,
    script_sha256, approval_hash, paths, affected_command, report_path, timeout_s, enabled,
    approved_at, updated_at)
  VALUES (p.user_id, p.repo_key, p.check_id, p.tier, p.command, p.script_text, p.script_sha256,
    p.approval_hash, p.paths, p.affected_command, p.report_path, p.timeout_s, true, now(), now())
  ON CONFLICT (user_id, repo_key, id) DO UPDATE SET tier = EXCLUDED.tier,
    command = EXCLUDED.command, script_text = EXCLUDED.script_text,
    script_sha256 = EXCLUDED.script_sha256, approval_hash = EXCLUDED.approval_hash,
    affected_command = EXCLUDED.affected_command, report_path = EXCLUDED.report_path,
    timeout_s = EXCLUDED.timeout_s, approved_at = now(), updated_at = now()
  WHERE k.user_id = p.user_id;
  DELETE FROM runtime.repo_check_proposal r
  WHERE r.user_id = p.user_id AND r.repo_key = p.repo_key
    AND (r.approval_hash = p.approval_hash OR (r.check_id = p.check_id AND r.state = 'pending'));
END $$;

CREATE OR REPLACE FUNCTION runtime.repo_check_decide(
  p_repo_key text, p_approve text[], p_reject text[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  rejected_keep constant integer := 50;
  v_user text := runtime.repo_check_lock(p_repo_key);
  v_all text[] := coalesce(p_approve, '{}') || coalesce(p_reject, '{}');
  v_approved jsonb := '[]';
  v_rejected jsonb := '[]';
  v_p runtime.repo_check_proposal;
  h text;
BEGIN
  IF NOT coalesce(cardinality(v_all) BETWEEN 1 AND 32
       AND (SELECT count(DISTINCT x) = count(*) FROM unnest(v_all) x)
       AND NOT EXISTS (SELECT 1 FROM unnest(v_all) x WHERE coalesce(x !~ '^[0-9a-f]{64}$', true)),
       false) THEN
    RAISE EXCEPTION 'check_invalid' USING ERRCODE = 'P0001';
  END IF;
  FOREACH h IN ARRAY coalesce(p_reject, '{}') LOOP
    UPDATE runtime.repo_check_proposal r SET state = 'rejected', decided_at = now()
    WHERE r.user_id = v_user AND r.repo_key = p_repo_key AND r.approval_hash = h
      AND r.state = 'pending'
    RETURNING r.* INTO v_p;
    IF NOT FOUND THEN RAISE EXCEPTION 'check_unknown' USING ERRCODE = 'P0001'; END IF;
    v_rejected := v_rejected || to_jsonb(v_p.check_id);
  END LOOP;
  DELETE FROM runtime.repo_check_proposal r
  WHERE r.user_id = v_user AND r.repo_key = p_repo_key AND r.state = 'rejected'
    AND r.approval_hash NOT IN (SELECT x.approval_hash FROM runtime.repo_check_proposal x
      WHERE x.user_id = v_user AND x.repo_key = p_repo_key AND x.state = 'rejected'
      ORDER BY x.decided_at DESC NULLS LAST, x.approval_hash DESC LIMIT rejected_keep);
  FOREACH h IN ARRAY coalesce(p_approve, '{}') LOOP
    SELECT r.* INTO v_p FROM runtime.repo_check_proposal r
    WHERE r.user_id = v_user AND r.repo_key = p_repo_key AND r.approval_hash = h
      AND r.state = 'pending'
    FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'check_unknown' USING ERRCODE = 'P0001'; END IF;
    PERFORM runtime.repo_check_approve(v_p);
    v_approved := v_approved || to_jsonb(v_p.check_id);
  END LOOP;
  RETURN jsonb_build_object('approved', v_approved, 'rejected', v_rejected);
END $$;

CREATE OR REPLACE FUNCTION runtime.repo_check_set(
  p_repo_key text, p_check_id text, p_enabled boolean, p_paths jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := runtime.repo_check_lock(p_repo_key);
  v_row runtime.repo_check;
BEGIN
  IF p_paths IS NOT NULL AND NOT runtime.repo_check_paths_ok(p_paths) THEN
    RAISE EXCEPTION 'check_invalid' USING ERRCODE = 'P0001';
  END IF;
  UPDATE runtime.repo_check k SET enabled = coalesce(p_enabled, k.enabled),
    paths = coalesce(p_paths, k.paths), updated_at = now()
  WHERE k.user_id = v_user AND k.repo_key = p_repo_key AND k.id = p_check_id
  RETURNING k.* INTO v_row;
  IF NOT FOUND THEN RAISE EXCEPTION 'check_unknown' USING ERRCODE = 'P0001'; END IF;
  RETURN to_jsonb(v_row);
END $$;

CREATE OR REPLACE FUNCTION runtime.repo_check_remove(p_repo_key text, p_check_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE v_user text := runtime.repo_check_lock(p_repo_key);
BEGIN
  DELETE FROM runtime.repo_check k
  WHERE k.user_id = v_user AND k.repo_key = p_repo_key AND k.id = p_check_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'check_unknown' USING ERRCODE = 'P0001'; END IF;
END $$;

CREATE OR REPLACE FUNCTION runtime.repo_setting_set(p_repo_key text, p_no_checks boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := runtime.repo_check_lock(p_repo_key);
  v_row runtime.repo_setting;
BEGIN
  IF p_no_checks IS NULL THEN RAISE EXCEPTION 'check_invalid' USING ERRCODE = 'P0001'; END IF;
  INSERT INTO runtime.repo_setting AS s (user_id, repo_key, no_checks, updated_at)
  VALUES (v_user, p_repo_key, p_no_checks, now())
  ON CONFLICT (user_id, repo_key) DO UPDATE SET no_checks = EXCLUDED.no_checks, updated_at = now()
  WHERE s.user_id = v_user
  RETURNING s.* INTO v_row;
  RETURN to_jsonb(v_row);
END $$;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('repo_check_lock', 'repo_check_paths_ok', 'repo_check_cap',
        'repo_check_approve', 'repo_check_decide', 'repo_check_set', 'repo_check_remove',
        'repo_setting_set')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.repo_check_decide(text, text[], text[]) TO platform_api_plans;
GRANT EXECUTE ON FUNCTION runtime.repo_check_set(text, text, boolean, jsonb) TO platform_api_plans;
GRANT EXECUTE ON FUNCTION runtime.repo_check_remove(text, text) TO platform_api_plans;
GRANT EXECUTE ON FUNCTION runtime.repo_setting_set(text, boolean) TO platform_api_plans;
