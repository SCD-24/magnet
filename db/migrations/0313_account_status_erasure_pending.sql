-- Owning component: operational-store (schema registry; account erasure sign-in block, additive,
-- idempotent). Refs #1430 (E2 slice 2, part 1): while an erasure request is open (state pending or
-- running, 0310) registry.get_account_status answers 'erasure_pending' for an approved account.
-- 1. The status is DERIVED and never stored. registry.account_status is untouched (its CHECK still
--    allows pending, approved, rejected and suspended), so an admin approve or restore cannot lift
--    the block, and cancelling the request (state 'cancelled') lifts it at once. A finished
--    request (state 'done') does not block.
-- 2. Precedence: rejected > suspended > erasure_pending > pending. Only an 'approved' account
--    turns into 'erasure_pending'; a rejected, suspended or pending one keeps its status, and an
--    unknown user is still 'pending' (fail closed).
-- 3. registry.erasure_request is FORCE RLS with a tenant policy on app.user_id, and the callers of
--    get_account_status (Agent Registry, Task Scheduler) set none. The SECURITY DEFINER function
--    runs as registry_owner, so registry_owner gets one SELECT-only policy (same shape as
--    account_owner on account_status, 0136). No other role gains anything: registry_service and
--    scheduler_service still cannot SELECT registry.erasure_request, they read one status string.
-- 4. Same signature, owner, SECURITY DEFINER, search_path and EXECUTE grants (registry_service,
--    scheduler_service) as 0136 and 0252.
-- Not changed here: registry.ensure_user (Platform API's gate) still returns the stored status.
-- Moving it to the derived status belongs with the Platform API allow-list for the erasure routes
-- (a user must still reach GET and DELETE /v1/account/erasure to cancel).
-- Locks: CREATE POLICY locks registry.erasure_request (new, tiny) until commit, bounded by
-- lock_timeout; CREATE OR REPLACE FUNCTION locks no table.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

GRANT SELECT ON registry.erasure_request TO registry_owner;
DROP POLICY IF EXISTS status_read ON registry.erasure_request;
CREATE POLICY status_read ON registry.erasure_request FOR SELECT TO registry_owner
  USING (current_user = 'registry_owner');

CREATE OR REPLACE FUNCTION registry.get_account_status(p_user public.ulid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
  SELECT coalesce(
    (SELECT CASE
        WHEN s.status = 'approved' AND EXISTS (
          SELECT 1 FROM registry.erasure_request e
           WHERE e.user_id = p_user AND e.state IN ('pending', 'running')
        ) THEN 'erasure_pending'
        ELSE s.status
      END
      FROM registry.account_status s WHERE s.user_id = p_user),
    'pending')
$$;

ALTER FUNCTION registry.get_account_status(public.ulid) OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION registry.get_account_status(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.get_account_status(public.ulid) TO registry_service;
GRANT EXECUTE ON FUNCTION registry.get_account_status(public.ulid) TO scheduler_service;
