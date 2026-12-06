-- Owning component: operational-store (schema registry; account erasure sign-in block for Platform
-- API, additive, idempotent). Refs #1430 (E2 slice 2, part 2).
-- registry.ensure_user is what Platform API's gate reads. For an existing user it returned the
-- STORED account status, so an account with an open erasure request (pending or running, 0310)
-- stayed 'approved' there while registry.get_account_status already answered 'erasure_pending'
-- (0313). It now returns registry.get_account_status(user), so the two readers agree. The status
-- is still derived and never stored: a cancel lifts it on the next call, and an admin approve or
-- restore cannot lift it. A user created by this call has no request, so the insert path is
-- unchanged. Same signature, return shape, owner, SECURITY DEFINER, search_path and EXECUTE grants
-- as 0251; the body is the 0251 body with the one RETURN QUERY changed.
-- get_account_status is owned by registry_owner and reads registry.erasure_request through the
-- SELECT-only policy of 0313, so no role gains anything: registry_service still cannot read the
-- table.
-- Locks: CREATE OR REPLACE FUNCTION locks no table.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION registry.ensure_user(
  p_id public.ulid, p_issuer text, p_subject text, p_username text,
  p_email text DEFAULT NULL, p_email_verified boolean DEFAULT false,
  p_name text DEFAULT NULL, p_is_admin_email boolean DEFAULT false,
  p_cap integer DEFAULT NULL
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
  v_under_cap boolean := false;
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
  IF v_admin THEN
    -- The account cap lock (same key in decide_account and apply_account_cap).
    PERFORM pg_advisory_xact_lock(hashtextextended('registry.account_cap', 0));
    v_under_cap := (SELECT count(*) FROM registry.account_status s WHERE s.status = 'approved')
      < greatest(coalesce(p_cap, 1), 1);
  END IF;
  LOOP
    SELECT u.id INTO v_existing FROM registry."user" u
      WHERE u.oidc_issuer = p_issuer AND u.oidc_subject = p_subject;
    IF FOUND THEN
      -- #977 phase 2: day-granular activity stamp. The WHERE keeps most calls from writing.
      UPDATE registry."user" u SET last_seen_at = now()
        WHERE u.id = v_existing
          AND (u.last_seen_at IS NULL OR u.last_seen_at < now() - interval '1 day');
      IF v_admin AND v_under_cap THEN
        UPDATE registry.account_status s
          SET status = 'approved', email = v_verified_email, email_verified = true
          WHERE s.user_id = v_existing AND s.status = 'pending';
      END IF;
      -- 0251: keep an approved or suspended account's verified email current, so
      -- apply_account_cap can tell a listed admin. The WHERE keeps most calls from writing.
      IF v_verified_email IS NOT NULL THEN
        UPDATE registry.account_status s
          SET email = v_verified_email, email_verified = true
          WHERE s.user_id = v_existing AND s.status IN ('approved', 'suspended')
            AND (s.email IS DISTINCT FROM v_verified_email OR NOT s.email_verified);
      END IF;
      -- 0314: the derived status (erasure_pending for an approved account with an open erasure
      -- request, 0313); 'pending' when there is no account row, as before.
      RETURN QUERY SELECT u.id, u.username, u.default_agent_id, false,
          registry.get_account_status(u.id)
        FROM registry."user" u
        WHERE u.id = v_existing;
      RETURN;
    END IF;
    BEGIN
      INSERT INTO registry."user" (id, username, oidc_issuer, oidc_subject)
        VALUES (p_id, v_name, p_issuer, p_subject);
      IF v_admin AND v_under_cap THEN
        v_status := 'approved';
      ELSIF v_admin THEN
        v_status := 'pending';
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

ALTER FUNCTION
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean, integer)
  OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean, integer)
  TO registry_service;
