-- Owning component: operational-store (schema registry; additive, idempotent).
-- Refs #171, #200, #201, #202, #203, #1430 (docs/architecture/account-erasure-worker.md section 4).
-- Builds on 0310 (registry.erasure_request), 0312 (state transition trigger), 0341 (erasure_running)
-- and 0346 (registry.erasure_verify).
--
-- Hardens the stage-10 verify migration (0346) in three forward-only steps:
--  1. Single source of truth for stage ordering (#201): defines registry.erasure_stage_rank(text)
--     (pure IMMUTABLE lookup matching docs/architecture/account-erasure-worker.md section 4),
--     attaches CHECK constraint erasure_request_stage_check on registry.erasure_request.stage
--     using that function, and updates registry.erasure_verify() to call it instead of keeping a
--     duplicated v_stages array. Future erasure migrations (claim gate, stage functions) should
--     call registry.erasure_stage_rank() rather than re-declaring the stage list.
--  2. Tightened verify_write RLS policy (#202): scopes registry_owner's cross-tenant UPDATE policy
--     on registry.erasure_request to rows that satisfy the verify gate (state = 'running' AND
--     grace_until <= clock_timestamp()) in both USING and WITH CHECK. Tenant-scoped updates (e.g.
--     platform_api_erasure's pending -> cancelled path or test fixtures setting app.user_id)
--     continue to pass through tenant_isolation (0310); cross-tenant owner writes without
--     app.user_id can only touch running, past-grace rows and cannot leave state = 'running' or
--     extend grace_until into the future.
--  3. Inline ERRCODE 42501 rationale (#203): documents why registry.erasure_verify() raises
--     insufficient_privilege (42501) with no detail on unverifiable requests (matching the gate/proof
--     convention of 0312 and 0341 so unknown, non-running, and in-grace requests fail uniformly with
--     no existence or state oracle).
--
-- What stays intentionally unchanged: EXECUTE on registry.erasure_verify(ulid) stays with
-- registry_owner only until the worker claim gate and job role grant arrive, and
-- registry.erasure_verify() still never sets db_verified until the rest of the inventory exists.
-- Locks: ALTER TABLE ADD CONSTRAINT and CREATE POLICY take brief locks on the small
-- registry.erasure_request table, bounded by lock_timeout.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

-- 1. Single SQL source of truth for the closed, ordered stage list of
--    docs/architecture/account-erasure-worker.md section 4 (1..13, NULL for unknown/NULL).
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

-- 2. Tighten verify_write to match the verify gate in both USING and WITH CHECK.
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

-- 3. Replace registry.erasure_verify() to use registry.erasure_stage_rank() and document 42501.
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
