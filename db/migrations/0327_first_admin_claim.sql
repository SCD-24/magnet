-- Owning component: operational-store (schema registry; local-mode first administrator, additive, idempotent).
-- Refs #45 (Phase 1, slice 2: the first account of a local install is its administrator).
-- Admin-ness is derived per call from a verified email in MAGNET_ADMIN_EMAILS and never stored (0136, 0251).
-- A local install has no mail server, so nobody can have a verified email and the first user would wait for an
-- approval nobody can give. This migration adds ONE durable claim, taken once, for the first account of the
-- install. It changes nothing for an install that does not switch the rule on (MAGNET_FIRST_USER_ADMIN, set by
-- `install.sh local` only; Agent Registry honours it for a loopback http issuer only), so a domain install
-- never reads or writes the claim.
-- 1. registry.first_admin_claim: at most one row (the primary key is the constant `true`), the user who holds
--    the claim. user_id has no foreign key on purpose, as erasure_request (0310): erasing the first user must
--    not free the claim for a later sign-up. FORCE RLS with an owner-only policy, as account_status (0136).
-- 2. registry.claim_first_admin(p_user): under one advisory lock, if a claim exists it answers whether p_user
--    holds it; otherwise it takes the claim for p_user ONLY while p_user is the only row of registry."user"
--    (any other account, whatever its status, means this is not the first account) and approves it when it is
--    pending. A rejected, suspended or erased-pending account never takes the claim. Returns true for the holder. Fails closed: two first
--    sign-ups at the same instant both see the other and neither claims (the operator then uses the
--    MAGNET_ADMIN_EMAILS steps of docs/development.md).
-- 3. registry.is_first_admin(p_user): read-only, whether p_user holds the claim.
-- Both are SECURITY DEFINER as registry_owner (registry."user" is FORCE RLS), EXECUTE for registry_service only.
-- Locks: CREATE TABLE on a new table; CREATE OR REPLACE FUNCTION locks no table.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS registry.first_admin_claim (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  user_id public.ulid NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE registry.first_admin_claim OWNER TO registry_owner;
ALTER TABLE registry.first_admin_claim ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.first_admin_claim FORCE ROW LEVEL SECURITY;
REVOKE ALL ON registry.first_admin_claim FROM PUBLIC;

DROP POLICY IF EXISTS claim_owner ON registry.first_admin_claim;
CREATE POLICY claim_owner ON registry.first_admin_claim FOR ALL TO registry_owner
  USING (current_user = 'registry_owner')
  WITH CHECK (current_user = 'registry_owner');

CREATE OR REPLACE FUNCTION registry.claim_first_admin(p_user public.ulid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
BEGIN
  IF p_user IS NULL THEN
    RETURN false;
  END IF;
  -- Once the claim exists nothing can change it: answer without the lock (every later sign-in takes this path).
  IF EXISTS (SELECT 1 FROM registry.first_admin_claim) THEN
    RETURN EXISTS (SELECT 1 FROM registry.first_admin_claim c WHERE c.user_id = p_user);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('registry.first_admin_claim', 0));
  IF EXISTS (SELECT 1 FROM registry.first_admin_claim) THEN
    RETURN EXISTS (SELECT 1 FROM registry.first_admin_claim c WHERE c.user_id = p_user);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM registry.account_status s
                  WHERE s.user_id = p_user AND s.status IN ('pending', 'approved'))
     OR EXISTS (SELECT 1 FROM registry."user" u WHERE u.id <> p_user) THEN
    RETURN false;
  END IF;
  INSERT INTO registry.first_admin_claim (user_id) VALUES (p_user);
  UPDATE registry.account_status s SET status = 'approved'
    WHERE s.user_id = p_user AND s.status = 'pending';
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION registry.is_first_admin(p_user public.ulid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
  SELECT EXISTS (SELECT 1 FROM registry.first_admin_claim c WHERE c.user_id = p_user)
$$;

ALTER FUNCTION registry.claim_first_admin(public.ulid) OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION registry.claim_first_admin(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.claim_first_admin(public.ulid) TO registry_service;
ALTER FUNCTION registry.is_first_admin(public.ulid) OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION registry.is_first_admin(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.is_first_admin(public.ulid) TO registry_service;
