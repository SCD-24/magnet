SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION registry.erasure_stage_rank(p_stage text)
RETURNS integer
LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog
AS $$
  SELECT CASE p_stage
    WHEN 'rechecked'        THEN 1
    WHEN 'secrets_done'     THEN 2
    WHEN 'agents_done'      THEN 3
    WHEN 'files_done'       THEN 4
    WHEN 'objects_done'     THEN 5
    WHEN 'memory_done'      THEN 6
    WHEN 'rows_done'        THEN 7
    WHEN 'user_deleted'     THEN 8
    WHEN 'caches_waited'    THEN 9
    WHEN 'db_verified'      THEN 10
    WHEN 'vault_verified'   THEN 11
    WHEN 'identity_pending' THEN 12
    WHEN 'identity_done'    THEN 13
    ELSE NULL
  END
$$;
ALTER FUNCTION registry.erasure_stage_rank(text) OWNER TO registry_owner;

ALTER TABLE registry.erasure_request
  DROP CONSTRAINT IF EXISTS erasure_request_stage_check;
ALTER TABLE registry.erasure_request
  ADD CONSTRAINT erasure_request_stage_check
  CHECK (stage IS NULL OR registry.erasure_stage_rank(stage) IS NOT NULL);

DROP POLICY IF EXISTS verify_write ON registry.erasure_request;
CREATE POLICY verify_write ON registry.erasure_request FOR UPDATE TO registry_owner
  USING (
    current_user = 'registry_owner'
    AND state = 'running'
    AND grace_until <= clock_timestamp()
  )
  WITH CHECK (
    current_user = 'registry_owner'
    AND state = 'running'
    AND grace_until <= clock_timestamp()
  );

CREATE OR REPLACE FUNCTION registry.erasure_verify(p_request_id public.ulid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_user text;
  v_stage text;
  v_vms integer;
  v_rewind boolean;
BEGIN
  SELECT e.user_id, e.stage INTO v_user, v_stage
    FROM registry.erasure_request e
   WHERE e.id = p_request_id
     AND e.state = 'running'
     AND e.grace_until <= clock_timestamp()
     FOR UPDATE;
  IF NOT FOUND THEN
    -- 42501 (no detail) matches the erasure gate/proof convention (0312, 0341): unknown,
    -- non-running, and in-grace requests fail uniformly with no existence or state oracle.
    RAISE EXCEPTION 'erasure request not verifiable' USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_vms := computer.erasure_count(v_user);
  v_rewind := v_vms > 0
    AND coalesce(registry.erasure_stage_rank(v_stage), 0)
        >= registry.erasure_stage_rank('agents_done');
  IF v_rewind THEN
    UPDATE registry.erasure_request
       SET stage = 'secrets_done', cursor = NULL
     WHERE id = p_request_id;
  END IF;

  RETURN jsonb_build_object(
    'counts', jsonb_build_object('computer.vm', v_vms),
    'rewound', v_rewind,
    'inventory_complete', false);
END
$$;
ALTER FUNCTION registry.erasure_verify(public.ulid) OWNER TO registry_owner;
REVOKE ALL ON FUNCTION registry.erasure_verify(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.erasure_verify(public.ulid) TO registry_owner;
