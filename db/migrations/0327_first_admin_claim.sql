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
