-- Owning component: operational-store (schema registry; additive, idempotent).
-- Refs #171, #1430 (account erasure, stage 10; docs/architecture/account-erasure-worker.md sections 4
-- and 4.1). Builds on 0310 (registry.erasure_request), 0313 (status_read) and 0343
-- (computer.erasure_count).
--
-- registry.erasure_verify(request_id): the counting half of stage 10. It reads the request row,
-- takes the user id FROM THE ROW (the caller names a request, never a user), counts the user's
-- computer.vm rows with computer.erasure_count and, when that count is above 0 and the request has
-- already completed stage 3 (agents_done) or a later stage, rewinds stage to secrets_done (the stage
-- before agents) and clears cursor, so the worker runs stage 3 again. It returns the counts as jsonb:
--   {"counts": {"computer.vm": N}, "rewound": true|false, "inventory_complete": false}.
-- It refuses (42501, no detail) unless the request is running with its grace period over, the same
-- proof computer.erasure_running (0341) gives.
--
-- WHAT THIS DOES NOT DO YET, on purpose:
--  * It never sets stage = 'db_verified'. Only the computer schema has a count function; the other
--    schemas of the inventory (db/erasure-inventory.yaml) have none, so a zero here proves nothing
--    about the rest, and "inventory_complete" stays false. The function that sets db_verified is
--    this one, extended with the other schemas' counts, once they exist (#1430).
--  * It has no claim_id or lease check and no guard trigger on stage: the worker loop, the claim
--    and the gate of section 3 are not built, and registry.erasure_request has no claim columns.
--    Because of that EXECUTE stays with registry_owner only: no service or job role can call it
--    until the gate and the job role's own grant arrive in the migration that adds them.
--
-- Rights it needs: registry_owner gets USAGE on schema computer and EXECUTE on computer.erasure_count
-- (0343 left that grant to this migration), and an UPDATE policy on registry.erasure_request limited
-- to current_user = 'registry_owner' (0313 gave it a SELECT policy only; the table is FORCE RLS).
-- The policy lets registry_owner's own definer functions update a request row; no other role is
-- affected, and registry_owner cannot sign in (it is a nologin role).
-- Locks: CREATE POLICY and CREATE OR REPLACE FUNCTION take a brief catalog lock and a lock on the
-- small registry.erasure_request, bounded by lock_timeout.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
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
