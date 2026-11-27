-- Owning component: operational-store (schema registry; #977 phase 2, slice F1: account counts).
-- 1. registry."user".last_seen_at: when the user last signed in, day granularity. registry.ensure_user
--    (the sign-in path) writes it only when it is NULL or older than one day, so most calls write
--    nothing. It is NULL for users that exist when this runs (not guessed) and now() for new users,
--    so a user counts as active only once seen after the upgrade. It is operational data about the
--    operator's own users: no function returns it and nothing sends it. It goes with the user row.
-- 2. registry.count_accounts(): one row of three integers (total, approved, active in the last 30
--    days). SECURITY DEFINER as registry_owner because registry."user" is FORCE RLS; it returns
--    counts only, never rows. A user with no account_status row counts as not approved (as
--    get_account_status reads it as pending). EXECUTE for registry_service only, no PUBLIC.
-- Nothing sends these counts: no network call, and no service calls the function yet.
-- ensure_user below is the 0136 body with one UPDATE added (same signature, CREATE OR REPLACE).
-- Locks: ADD COLUMN with no default and SET DEFAULT are metadata only.

ALTER TABLE registry."user" ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
ALTER TABLE registry."user" ALTER COLUMN last_seen_at SET DEFAULT now();

CREATE OR REPLACE FUNCTION registry.ensure_user(
  p_id public.ulid, p_issuer text, p_subject text, p_username text,
  p_email text DEFAULT NULL, p_email_verified boolean DEFAULT false,
  p_name text DEFAULT NULL, p_is_admin_email boolean DEFAULT false
)
RETURNS TABLE (
  id public.ulid, username text, default_agent_id public.ulid, created boolean, status text
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
#variable_conflict use_column
DECLARE
  v_name text := p_username;
  v_suffix int := 0;
  v_email text := NULL;
  v_verified_email text := NULL;
  v_admin boolean;
  v_existing public.ulid;
  v_status text;
BEGIN
  IF p_id IS NULL OR p_issuer IS NULL OR p_subject IS NULL OR p_username IS NULL THEN
    RAISE EXCEPTION 'ensure_user requires id, issuer, subject and username';
  END IF;
  -- An unverified email is stored for display only and never matches anything.
  IF p_email IS NOT NULL AND btrim(p_email) <> '' THEN
    v_email := lower(btrim(p_email));
    IF coalesce(p_email_verified, false) THEN
      v_verified_email := v_email;
    END IF;
  END IF;
  v_admin := coalesce(p_is_admin_email, false) AND v_verified_email IS NOT NULL;
  LOOP
    SELECT u.id INTO v_existing FROM registry."user" u
      WHERE u.oidc_issuer = p_issuer AND u.oidc_subject = p_subject;
    IF FOUND THEN
      -- #977 phase 2: day-granular activity stamp. The WHERE keeps most calls from writing.
      UPDATE registry."user" u SET last_seen_at = now()
        WHERE u.id = v_existing
          AND (u.last_seen_at IS NULL OR u.last_seen_at < now() - interval '1 day');
      IF v_admin THEN
        UPDATE registry.account_status s
          SET status = 'approved', email = v_verified_email, email_verified = true
          WHERE s.user_id = v_existing AND s.status = 'pending';
      END IF;
      RETURN QUERY SELECT u.id, u.username, u.default_agent_id, false,
          coalesce(s.status, 'pending')
        FROM registry."user" u LEFT JOIN registry.account_status s ON s.user_id = u.id
        WHERE u.id = v_existing;
      RETURN;
    END IF;
    BEGIN
      INSERT INTO registry."user" (id, username, oidc_issuer, oidc_subject)
        VALUES (p_id, v_name, p_issuer, p_subject);
      IF v_admin THEN
        v_status := 'approved';
      ELSIF v_verified_email IS NOT NULL AND EXISTS (
        SELECT 1 FROM registry.account_status s
          WHERE s.email = v_verified_email AND s.email_verified AND s.status = 'rejected'
      ) THEN
        v_status := 'rejected';
      ELSE
        v_status := 'pending';
      END IF;
      INSERT INTO registry.account_status (user_id, email, email_verified, status)
        VALUES (p_id, v_email, v_verified_email IS NOT NULL, v_status);
      RETURN QUERY SELECT p_id, v_name, NULL::public.ulid, true, v_status;
      RETURN;
    EXCEPTION WHEN unique_violation THEN
      IF EXISTS (SELECT 1 FROM registry."user" u WHERE u.id = p_id) THEN
        IF NOT EXISTS (SELECT 1 FROM registry."user" u
          WHERE u.oidc_issuer = p_issuer AND u.oidc_subject = p_subject) THEN
          RAISE EXCEPTION 'user id % already linked to another identity', p_id;
        END IF;
      ELSE
        v_suffix := v_suffix + 1;
        v_name := p_username || v_suffix::text;
      END IF;
    END;
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION registry.count_accounts()
RETURNS TABLE (total integer, approved integer, active_30d integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
  SELECT count(*)::integer,
         (count(*) FILTER (WHERE s.status = 'approved'))::integer,
         (count(*) FILTER (WHERE u.last_seen_at >= now() - interval '30 days'))::integer
  FROM registry."user" u
  LEFT JOIN registry.account_status s ON s.user_id = u.id
$$;

ALTER FUNCTION registry.count_accounts() OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION registry.count_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.count_accounts() TO registry_service;
