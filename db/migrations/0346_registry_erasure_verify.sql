SET LOCAL lock_timeout = '5s';

GRANT USAGE ON SCHEMA computer TO registry_owner;
GRANT EXECUTE ON FUNCTION computer.erasure_count(text) TO registry_owner;

DROP POLICY IF EXISTS verify_write ON registry.erasure_request;
CREATE POLICY verify_write ON registry.erasure_request FOR UPDATE TO registry_owner
  USING (current_user = 'registry_owner')
  WITH CHECK (current_user = 'registry_owner');

CREATE OR REPLACE FUNCTION registry.erasure_verify(p_request_id public.ulid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  -- The closed, ordered list of section 4 up to stage 3: a stage at or after agents_done has
  -- already been past the VM step.
  v_stages constant text[] := ARRAY[
    'rechecked', 'secrets_done', 'agents_done', 'files_done', 'objects_done', 'memory_done',
    'rows_done', 'user_deleted', 'caches_waited', 'db_verified', 'vault_verified',
    'identity_pending', 'identity_done'];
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
    RAISE EXCEPTION 'erasure request not verifiable' USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_vms := computer.erasure_count(v_user);
  v_rewind := v_vms > 0
    AND coalesce(array_position(v_stages, v_stage), 0) >= array_position(v_stages, 'agents_done');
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
